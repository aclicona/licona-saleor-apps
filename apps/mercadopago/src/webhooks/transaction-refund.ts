import { randomUUID } from 'node:crypto'
import type { ConfigPagos } from '../config.js'
import { clasificarMedio, mensajeMedioNoReembolsable, type MedioConsultado } from '../lib/medio-reembolsable.js'
import { ImporteInvalido, MONEDA_COP, pesosCopDesdeSaleor } from '../lib/money.js'
import { referenciaReembolsoSinId } from '../lib/referencia-reembolso.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import {
  MENSAJE_IMPORTE_INVALIDO,
  MENSAJE_MONEDA,
  MENSAJE_PAGO_AJENO,
  MENSAJE_PAGO_NO_REEMBOLSABLE,
  MENSAJE_REEMBOLSO_EXCEDE,
  MENSAJE_REEMBOLSO_NO_APROBADO,
  MENSAJE_REEMBOLSO_RECHAZADO,
  MENSAJE_REEMBOLSO_SIN_PAGO,
  MENSAJE_REEMBOLSO_SIN_TIEMPO,
  importeDelEvento,
  respuestaFallo,
} from '../lib/respuestas.js'
import { MercadoPagoHttpError, MercadoPagoSinRespuesta, esRechazoDefinitivo } from '../mercadopago/error.js'
import type { ClienteMercadoPago, PagoMercadoPago } from '../mercadopago/tipos.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'
import { crearManejadorFirmado, type ContextoFirmado } from './manejador-firmado.js'

/** El `pspReference` de una transacción cobrada es el id numérico del pago (partes 3 y 4). */
const ID_PAGO = /^\d{1,30}$/

/** Tope propio de la consulta previa del pago (como `TOPE_CONSULTA_MS` de wompi, B-2686): deja plazo para crear. */
export const TOPE_CONSULTA_MS = 4000

/** Estados de reembolso finales en fallo (REF`create-refund/post.md`). `approved` es el éxito; el resto, no final. */
const REEMBOLSO_FALLIDO: ReadonlySet<string> = new Set(['rejected', 'cancelled'])

export interface DependenciasReembolso {
  mercadopago: Pick<ClienteMercadoPago, 'obtenerPago' | 'reembolsar'>
}

function prop(o: unknown, clave: string): unknown {
  return typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[clave] : undefined
}

/** Lo que se loguea de un error: clase y status. Nunca el objeto: el cuerpo de error de MP puede traer datos del pagador. */
function resumenError(err: unknown): Record<string, unknown> {
  if (err instanceof MercadoPagoHttpError) return { tipo: err.name, status: err.status }
  if (err instanceof MercadoPagoSinRespuesta) return { tipo: err.name, abortada: err.abortada }
  return { tipo: err instanceof Error ? err.name : typeof err }
}

type Consulta = { tipo: 'pago'; pago: PagoMercadoPago } | { tipo: 'desconocido' }

/** Consulta previa del pago con tope propio. Es una ayuda: si falla, el reembolso se intenta igual (como wompi). */
async function consultarPago(deps: DependenciasReembolso, idPago: string, { log, plazo }: ContextoFirmado): Promise<Consulta> {
  try {
    const signal = AbortSignal.any([plazo.signal, AbortSignal.timeout(TOPE_CONSULTA_MS)])
    return { tipo: 'pago', pago: await deps.mercadopago.obtenerPago(idPago, signal) }
  } catch (err) {
    log.warn(resumenError(err), 'No se pudo consultar el pago antes del reembolso; se intenta igual')
    return { tipo: 'desconocido' }
  }
}

/**
 * TRANSACTION_REFUND_REQUESTED con la App encendida (B-430 parte 5, B-2822). `POST /v1/payments/{id}/refunds` sobre el
 * pago del `pspReference` (el id numérico del pago aprobado).
 *
 * | Caso | Respuesta |
 * |---|---|
 * | sin pspReference de pago, importe con decimales reales o moneda ≠ COP | `REFUND_FAILURE` sin red |
 * | pago de otra referencia, no `approved`, medio sin reembolso por API (efectivo, PSE) o importe > saldo | `REFUND_FAILURE` sin pedir nada (B-2686) |
 * | reembolso `approved` | `REFUND_SUCCESS`, `pspReference` = id del reembolso |
 * | reembolso `rejected`/`cancelled` | `REFUND_FAILURE` con su `pspReference` |
 * | reembolso en otro estado (`in_process`, `authorized`, …) | asíncrona: solo `pspReference` (queda `REFUND_REQUEST`) |
 * | 4xx al crear (salvo 408/429), o el plazo se agotó antes de crear | `REFUND_FAILURE`: MP no lo procesó |
 * | timeout, red, 5xx, 408/429 o respuesta sin la forma documentada | asíncrona con `<pago>:reembolso-sin-id:<clave>` |
 *
 * Desconocido nunca es `REFUND_FAILURE` (B-1071 de wompi): es final en Saleor e invita a reembolsar dos veces. La
 * conciliación (`lib/conciliacion.ts`) cierra el `REFUND_REQUEST` cuando Mercado Pago lo resuelve.
 *
 * Total o parcial: sin `amount` (total) solo si la consulta previa confirma que el pedido es exactamente el importe del
 * pago y nada se ha reembolsado aún; en cualquier otro caso se envía `amount`, que vale para ambos.
 *
 * `X-Idempotency-Key`: un UUID por petición. Saleor no trae un id de la solicitud de reembolso y dos parciales del
 * mismo importe son legítimos: una clave derivada del importe los fundiría en uno.
 */
export async function reembolsarPago(ctx: ContextoFirmado, deps: DependenciasReembolso) {
  const { cuerpo, log, plazo } = ctx
  const transactionId = prop(prop(cuerpo, 'transaction'), 'id')
  const idPago = prop(prop(cuerpo, 'transaction'), 'pspReference')
  const action = prop(cuerpo, 'action')
  const moneda = prop(action, 'currency')
  const amount = importeDelEvento(cuerpo)
  const fallo = (message: string, extra: Record<string, unknown> = {}) => ({
    result: 'REFUND_FAILURE',
    ...(amount === undefined ? {} : { amount }),
    ...extra,
    message,
  })

  if (typeof idPago !== 'string' || !ID_PAGO.test(idPago)) {
    log.warn({}, 'Reembolso sin un pago de Mercado Pago en el pspReference (no hubo cobro aprobado): no se pide nada')
    return fallo(MENSAJE_REEMBOLSO_SIN_PAGO)
  }
  if (moneda !== MONEDA_COP) {
    log.error({ moneda: typeof moneda === 'string' ? moneda.slice(0, 8) : undefined }, 'Reembolso en una moneda distinta de COP')
    return fallo(MENSAJE_MONEDA)
  }
  let pesos: number
  try {
    pesos = pesosCopDesdeSaleor(prop(action, 'amount'), moneda)
  } catch (err) {
    if (!(err instanceof ImporteInvalido)) throw err
    log.error({ amount, motivo: err.message }, 'Importe de reembolso inválido: no se pide nada a Mercado Pago')
    return fallo(MENSAJE_IMPORTE_INVALIDO)
  }
  const plog = log.child({ pagoMercadoPago: idPago })

  const consulta = await consultarPago(deps, idPago, ctx)
  let total = false
  if (consulta.tipo === 'pago') {
    const { pago } = consulta
    const medio: MedioConsultado = clasificarMedio(pago)
    plog.info({ estado: pago.status, medio: medio.medio ?? null }, 'Pago consultado antes del reembolso')
    let referencia: string | undefined
    try {
      referencia = referenciaParaMercadoPago(String(transactionId))
    } catch {
      referencia = undefined
    }
    if (String(pago.id) !== idPago || referencia === undefined || pago.external_reference !== referencia) {
      plog.error({ revisionHumana: true }, 'El pago del pspReference no es de esta transacción: no se reembolsa')
      return fallo(MENSAJE_PAGO_AJENO)
    }
    if (pago.status !== 'approved') {
      plog.warn({ estado: pago.status }, 'Pago no aprobado en Mercado Pago: no se pide el reembolso')
      return fallo(MENSAJE_PAGO_NO_REEMBOLSABLE)
    }
    if (medio.veredicto === 'no_reembolsable') {
      plog.warn({ medio: medio.medio, amount }, 'Medio sin reembolso por API: no se pide a Mercado Pago')
      return fallo(mensajeMedioNoReembolsable(medio))
    }
    const cobrado = pago.transaction_amount
    const reembolsado = pago.transaction_amount_refunded ?? 0
    if (typeof cobrado === 'number' && pesos > cobrado - reembolsado) {
      plog.warn({ amount, cobrado, reembolsado }, 'Reembolso mayor que el saldo reembolsable: no se pide')
      return fallo(MENSAJE_REEMBOLSO_EXCEDE)
    }
    total = reembolsado === 0 && pesos === cobrado
  }

  // La consulta previa pudo agotar el plazo: sin tiempo NO se crea nada, y eso sí es un fallo cierto (nada existe en
  // Mercado Pago). Crear con la señal ya abortada solo fabricaría un «desconocido» falso.
  if (plazo.signal.aborted || plazo.restanteMs() <= 0) {
    plog.warn({ amount }, 'Plazo agotado antes de crear el reembolso: no se pide nada a Mercado Pago')
    return fallo(MENSAJE_REEMBOLSO_SIN_TIEMPO)
  }

  const clave = randomUUID()
  try {
    const reembolso = await deps.mercadopago.reembolsar(
      idPago,
      total ? { claveIdempotencia: clave } : { claveIdempotencia: clave, importe: pesos, moneda: MONEDA_COP },
      plazo.signal,
    )
    const pspReference = String(reembolso.id)
    const estado = reembolso.status ?? null
    plog.info({ reembolsoMercadoPago: pspReference, estadoReembolso: estado, total }, 'Reembolso creado en Mercado Pago')
    if (estado === 'approved') return { result: 'REFUND_SUCCESS', ...(amount === undefined ? {} : { amount }), pspReference }
    if (estado !== null && REEMBOLSO_FALLIDO.has(estado)) {
      plog.warn({ reembolsoMercadoPago: pspReference, estadoReembolso: estado }, 'Mercado Pago no aprobó el reembolso')
      return fallo(MENSAJE_REEMBOLSO_NO_APROBADO, { pspReference })
    }
    // `in_process`, `authorized` o un estado no documentado: no final. Queda REFUND_REQUEST; lo cierra la conciliación.
    plog.warn({ reembolsoMercadoPago: pspReference, estadoReembolso: estado }, 'Reembolso no final en Mercado Pago: respuesta asíncrona')
    return { pspReference }
  } catch (err) {
    if (esRechazoDefinitivo(err)) {
      plog.error({ status: err.status, amount }, 'Mercado Pago rechazó crear el reembolso')
      return fallo(MENSAJE_REEMBOLSO_RECHAZADO)
    }
    // B-1071/B-1077 de wompi: el reembolso pudo crearse. Sin `result` + referencia única: queda REFUND_REQUEST.
    const nivel = plazo.signal.aborted ? 'warn' : 'error'
    plog[nivel](
      { ...resumenError(err), amount },
      'Estado del reembolso en Mercado Pago desconocido; se responde sin resultado final (REFUND_REQUEST) para no cerrarlo como fallido',
    )
    return { pspReference: referenciaReembolsoSinId(idPago, clave) }
  }
}

/** TRANSACTION_REFUND_REQUESTED: apagada responde `REFUND_FAILURE` fijo (parte 1); encendida reembolsa (parte 5). */
export function crearManejadorTransactionRefund(config: ConfigPagos, deps?: DependenciasReembolso): Manejador {
  const webhook = 'transaction-refund-requested'
  if (!config.activa || !deps) return crearManejadorApagado(webhook, config, (cuerpo) => respuestaFallo('REFUND_FAILURE', cuerpo))
  return crearManejadorFirmado(webhook, (ctx) => reembolsarPago(ctx, deps))
}
