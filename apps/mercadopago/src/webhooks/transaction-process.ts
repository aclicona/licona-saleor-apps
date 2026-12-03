import type { ConfigPagos } from '../config.js'
import { MONEDA_COP, pesosCopDesdeSaleor } from '../lib/money.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import {
  MENSAJE_PAGO_DESCONOCIDO,
  MENSAJE_PAGO_PENDIENTE,
  MENSAJE_PAGO_RECHAZADO,
  MENSAJE_SIN_PAGO,
  accionesParaResultado,
  importeDelEvento,
  respuestaFallo,
} from '../lib/respuestas.js'
import { MercadoPagoRespuestaInvalida } from '../mercadopago/error.js'
import { resultadoParaEstado } from '../mercadopago/estados.js'
import type { PagoMercadoPago } from '../mercadopago/tipos.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'
import { crearManejadorFirmado, type ContextoFirmado } from './manejador-firmado.js'
import type { DependenciasPago } from './transaction-initialize.js'

/** Estados de un pago aún en camino: el comprador espera, no reintenta. */
const EN_CURSO: ReadonlySet<string> = new Set(['pending', 'in_process', 'authorized'])

function prop(o: unknown, clave: string): unknown {
  return typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[clave] : undefined
}

/** ¿El pago cobró exactamente lo que dice la transacción? Si no, no se reporta como éxito. */
function cuadra(p: PagoMercadoPago, importe: unknown, moneda: unknown): boolean {
  try {
    return moneda === MONEDA_COP && p.currency_id === MONEDA_COP && p.transaction_amount === pesosCopDesdeSaleor(importe, moneda)
  } catch {
    return false
  }
}

/**
 * TRANSACTION_PROCESS_SESSION con la App encendida (B-430 parte 3, B-2820). El comprador vuelve de Checkout Pro y
 * el storefront pregunta cómo quedó: se buscan los pagos por la `external_reference` de la transacción (los
 * resultados vienen del más reciente al más antiguo).
 *
 * | Pagos encontrados | Respuesta |
 * |---|---|
 * | uno `approved` con el importe y la moneda | `CHARGE_SUCCESS`, `pspReference` = id del pago, acción REFUND |
 * | `approved` con otro importe/moneda (o `action.currency` ≠ COP) | `CHARGE_ACTION_REQUIRED` + revisión humana |
 * | varios `approved` | `CHARGE_SUCCESS` del más reciente + revisión humana (doble cobro dentro de la preferencia) |
 * | `pending`/`in_process`/`authorized` | `CHARGE_ACTION_REQUIRED` «pendiente» con la url |
 * | `rejected` (y nada mejor) | `CHARGE_ACTION_REQUIRED` «reintente» con la MISMA url: NO es fallo (ruling de Fable) |
 * | ninguno, o solo `cancelled` | `CHARGE_ACTION_REQUIRED` «sin pago» con la url |
 * | `in_mediation`/`charged_back`/`refunded` sin aprobado | `CHARGE_ACTION_REQUIRED` + revisión humana |
 * | la búsqueda falla (red, 5xx, plazo, más de una página) | `CHARGE_ACTION_REQUIRED` «desconocido» |
 *
 * Nunca `CHARGE_FAILURE`: es final en Saleor, y mientras la preferencia viva el comprador puede pagar. La transacción
 * la cierran el pago aprobado (este handler o las notificaciones, parte 4) o la conciliación al vencer (parte 5).
 * La url (`init_point`) se relee de la preferencia (`pspReference`); si no se puede, se responde sin ella.
 */
export async function procesarPago({ cuerpo, log, plazo }: ContextoFirmado, deps: DependenciasPago) {
  const transactionId = prop(prop(cuerpo, 'transaction'), 'id')
  const pspCrudo = prop(prop(cuerpo, 'transaction'), 'pspReference')
  const psp = typeof pspCrudo === 'string' && pspCrudo !== '' ? pspCrudo : undefined
  const importeCrudo = prop(prop(cuerpo, 'action'), 'amount')
  const moneda = prop(prop(cuerpo, 'action'), 'currency')
  const amount = importeDelEvento(cuerpo)
  const base = { result: 'CHARGE_ACTION_REQUIRED', ...(amount === undefined ? {} : { amount }) }
  const urlDePreferencia = async (id: string) => {
    try {
      return (await deps.mercadopago.obtenerPreferencia(id, plazo.signal)).init_point
    } catch (err) {
      log.warn({ err, pspReference: id }, 'No se pudo leer la preferencia: se responde sin url')
      return undefined
    }
  }
  const pendiente = async (message: string) => {
    const url = psp ? await urlDePreferencia(psp) : undefined
    return { ...base, ...(psp ? { pspReference: psp } : {}), actions: accionesParaResultado('CHARGE_ACTION_REQUIRED'), message, ...(url ? { data: { url } } : {}) }
  }

  let pagos: PagoMercadoPago[]
  try {
    const referencia = referenciaParaMercadoPago(String(transactionId))
    pagos = await deps.mercadopago.buscarPagosPorReferencia(referencia, plazo.signal)
  } catch (err) {
    // La búsqueda sin `limit`/`offset` lanza si `paging.total` supera lo recibido (docs/mercadopago-estados.md): una
    // página incompleta podría esconder el pago aprobado. No se reintenta en bucle: lo mira una persona.
    if (err instanceof MercadoPagoRespuestaInvalida && /más de una página/.test(err.message)) {
      log.error({ err, revisionHumana: true }, 'Búsqueda de pagos con más de una página: no se puede afirmar el estado; revisión humana')
    } else {
      log.error({ err, abortado: plazo.signal.aborted }, 'No se pudo consultar Mercado Pago; se responde CHARGE_ACTION_REQUIRED')
    }
    return { ...base, ...(psp ? { pspReference: psp } : {}), actions: accionesParaResultado('CHARGE_ACTION_REQUIRED'), message: MENSAJE_PAGO_DESCONOCIDO }
  }

  const aprobados = pagos.filter((p) => p.status === 'approved')
  const buenos = aprobados.filter((p) => cuadra(p, importeCrudo, moneda))
  if (aprobados.length > buenos.length) {
    log.error(
      { revisionHumana: true, pagos: aprobados.map((p) => ({ id: p.id, importe: p.transaction_amount, moneda: p.currency_id })) },
      'Pago aprobado con un importe o moneda distintos de la transacción: no se reporta como cobro',
    )
  }
  if (aprobados.length > 1) {
    log.error({ revisionHumana: true, pagos: aprobados.map((p) => p.id) }, 'Hay más de un pago aprobado para esta transacción: posible doble cobro')
  }
  const aprobado = buenos[0]
  if (aprobado) {
    const result = 'CHARGE_SUCCESS'
    log.info({ pspReference: String(aprobado.id), estado: aprobado.status, result }, 'Pago aprobado en Mercado Pago')
    return { result, ...(amount === undefined ? {} : { amount }), pspReference: String(aprobado.id), actions: accionesParaResultado(result) }
  }

  for (const p of pagos) {
    if (resultadoParaEstado(p.status).tipo !== 'evento' || p.status === 'refunded') {
      log.error({ revisionHumana: true, estado: p.status, pago: p.id }, 'Pago en un estado que no se traduce solo (disputa, contracargo, devolución o desconocido)')
    }
  }
  const estados = pagos.map((p) => p.status)
  log.info({ estados, psp }, 'Sin pago aprobado en Mercado Pago')
  if (estados.some((e) => EN_CURSO.has(e))) return pendiente(MENSAJE_PAGO_PENDIENTE)
  if (estados.includes('rejected')) return pendiente(MENSAJE_PAGO_RECHAZADO)
  return pendiente(MENSAJE_SIN_PAGO)
}

/** TRANSACTION_PROCESS_SESSION: apagada responde `CHARGE_FAILURE` fijo (parte 1); encendida busca los pagos. */
export function crearManejadorTransactionProcess(config: ConfigPagos, deps?: DependenciasPago): Manejador {
  const webhook = 'transaction-process-session'
  if (!config.activa || !deps) return crearManejadorApagado(webhook, config, (cuerpo) => respuestaFallo('CHARGE_FAILURE', cuerpo))
  return crearManejadorFirmado(webhook, (ctx) => procesarPago(ctx, deps))
}
