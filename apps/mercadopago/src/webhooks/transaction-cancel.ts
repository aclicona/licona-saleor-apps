import type { ConfigPagos } from '../config.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import {
  MENSAJE_ANULACION_COBRADO,
  MENSAJE_ANULACION_FALLIDA,
  MENSAJE_ANULACION_SIN_PENDIENTE,
  importeDelEvento,
  respuestaFallo,
} from '../lib/respuestas.js'
import { MercadoPagoHttpError, MercadoPagoSinRespuesta } from '../mercadopago/error.js'
import { estadoParaLog } from '../mercadopago/estados.js'
import type { ClienteMercadoPago, PagoMercadoPago } from '../mercadopago/tipos.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'
import { crearManejadorFirmado, type ContextoFirmado } from './manejador-firmado.js'

/** Únicos estados que se anulan (ruling de Fable sobre la contradicción de la doc; `docs/mercadopago-estados.md`). */
const ANULABLES: ReadonlySet<string> = new Set(['pending', 'in_process'])

export interface DependenciasAnulacion {
  mercadopago: Pick<ClienteMercadoPago, 'buscarPagosPorReferencia' | 'cancelar'>
}

function prop(o: unknown, clave: string): unknown {
  return typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[clave] : undefined
}

function resumenError(err: unknown): Record<string, unknown> {
  if (err instanceof MercadoPagoHttpError) return { tipo: err.name, status: err.status }
  if (err instanceof MercadoPagoSinRespuesta) return { tipo: err.name, abortada: err.abortada }
  return { tipo: err instanceof Error ? err.name : typeof err }
}

/**
 * TRANSACTION_CANCELATION_REQUESTED con la App encendida (B-430 parte 5, B-2822).
 *
 * Busca los pagos de la transacción por `external_reference` (el `pspReference` puede ser aún la preferencia) y
 * anula con `PUT /v1/payments/{id}` `{"status":"cancelled"}` SOLO los `pending`/`in_process`:
 *
 * | Pagos | Respuesta |
 * |---|---|
 * | alguno `approved` | `CANCEL_FAILURE` «use un reembolso» (sin PUT) |
 * | ninguno `pending`/`in_process` | `CANCEL_FAILURE` «no hay pago pendiente» (sin PUT) |
 * | todos los anulables quedan `cancelled` | `CANCEL_SUCCESS`, `pspReference` = id del primero |
 * | búsqueda o algún PUT fallan, o MP no lo deja en `cancelled` | `CANCEL_FAILURE` «verifique y reintente» |
 *
 * `CANCEL_FAILURE` ante lo desconocido (a diferencia del reembolso): no mueve dinero ni invita a cobrar dos veces; el
 * pago sigue pendiente en MP y el operador puede reintentar. `X-Idempotency-Key` = `cancelacion-<id del pago>`:
 * anular es idempotente por naturaleza ([NV] que MP la respete aquí).
 *
 * Riesgo conocido: anular el pago no vence la preferencia; mientras siga vigente (≈30 min desde el inicio) el
 * comprador podría pagarla otra vez, y la notificación lo reportaría como cobro.
 */
export async function anularPago({ cuerpo, log, plazo }: ContextoFirmado, deps: DependenciasAnulacion) {
  const amount = importeDelEvento(cuerpo)
  const fallo = (message: string) => ({ result: 'CANCEL_FAILURE', ...(amount === undefined ? {} : { amount }), message })

  let referencia: string
  try {
    referencia = referenciaParaMercadoPago(String(prop(prop(cuerpo, 'transaction'), 'id')))
  } catch {
    log.error({}, 'ID de transacción sin la forma esperada: no se puede buscar el pago a anular')
    return fallo(MENSAJE_ANULACION_FALLIDA)
  }

  let pagos: PagoMercadoPago[]
  try {
    pagos = await deps.mercadopago.buscarPagosPorReferencia(referencia, plazo.signal)
  } catch (err) {
    log.error({ ...resumenError(err), abortado: plazo.signal.aborted }, 'No se pudo consultar Mercado Pago para anular: CANCEL_FAILURE')
    return fallo(MENSAJE_ANULACION_FALLIDA)
  }
  if (pagos.some((p) => p.status === 'approved')) {
    log.warn({ estados: pagos.map((p) => estadoParaLog(p.status)) }, 'Anulación pedida sobre un pago ya aprobado: se debe reembolsar')
    return fallo(MENSAJE_ANULACION_COBRADO)
  }
  const anulables = pagos.filter((p) => ANULABLES.has(p.status))
  if (anulables.length === 0) {
    log.info({ estados: pagos.map((p) => estadoParaLog(p.status)) }, 'Sin pagos pending/in_process que anular')
    return fallo(MENSAJE_ANULACION_SIN_PENDIENTE)
  }

  const anulados: string[] = []
  for (const p of anulables) {
    const id = String(p.id)
    try {
      const r = await deps.mercadopago.cancelar(id, { claveIdempotencia: `cancelacion-${id}` }, plazo.signal)
      if (r.status === 'cancelled') anulados.push(id)
      else log.warn({ pagoMercadoPago: id, estado: estadoParaLog(r.status) }, 'Mercado Pago no dejó el pago en cancelled')
    } catch (err) {
      log.warn({ ...resumenError(err), pagoMercadoPago: id }, 'No se pudo anular el pago en Mercado Pago')
    }
  }
  if (anulados.length === anulables.length) {
    log.info({ anulados }, 'Pagos anulados en Mercado Pago')
    return { result: 'CANCEL_SUCCESS', ...(amount === undefined ? {} : { amount }), pspReference: anulados[0] }
  }
  if (anulados.length > 0) {
    log.error({ anulados, pendientes: anulables.length - anulados.length, revisionHumana: true }, 'Anulación parcial: algunos pagos quedaron sin anular')
  }
  return fallo(MENSAJE_ANULACION_FALLIDA)
}

/** TRANSACTION_CANCELATION_REQUESTED: apagada responde `CANCEL_FAILURE` fijo (parte 1); encendida anula (parte 5). */
export function crearManejadorTransactionCancel(config: ConfigPagos, deps?: DependenciasAnulacion): Manejador {
  const webhook = 'transaction-cancelation-requested'
  if (!config.activa || !deps) return crearManejadorApagado(webhook, config, (cuerpo) => respuestaFallo('CANCEL_FAILURE', cuerpo))
  return crearManejadorFirmado(webhook, (ctx) => anularPago(ctx, deps))
}
