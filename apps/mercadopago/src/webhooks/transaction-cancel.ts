import type { ConfigPagos } from '../config.js'
import { claveDeSaleor } from '../lib/clave-idempotencia.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import { referenciaFallida } from '../lib/referencia-fallida.js'
import {
  MENSAJE_ANULACION_COBRADO,
  MENSAJE_ANULACION_FALLIDA,
  MENSAJE_ANULACION_SIN_PENDIENTE,
  MENSAJE_SIN_CLAVE_IDEMPOTENCIA,
  importeDelEvento,
  respuestaFallo,
} from '../lib/respuestas.js'
import { MercadoPagoHttpError, MercadoPagoSinRespuesta } from '../mercadopago/error.js'
import { estadoParaLog } from '../mercadopago/estados.js'
import type { ClienteMercadoPago, PagoMercadoPago } from '../mercadopago/tipos.js'
import { EXPIRACION_PREFERENCIA_MS } from './transaction-initialize.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'
import { crearManejadorFirmado, type ContextoFirmado } from './manejador-firmado.js'

/** Únicos estados que se anulan (ruling de Fable sobre la contradicción de la doc; `docs/mercadopago-estados.md`). */
const ANULABLES: ReadonlySet<string> = new Set(['pending', 'in_process'])

/** `pspReference` con forma de id de preferencia (no un id numérico de pago): `<collector>-<uuid>` en la práctica. */
const PSP_PREFERENCIA = /^(?!\d+$)[A-Za-z0-9_-]{1,128}$/

/** Holgura de reloj entre Mercado Pago (`date_created`) y este proceso antes de dar la preferencia por vencida. */
export const HOLGURA_RELOJ_MS = 5 * 60_000

export interface DependenciasAnulacion {
  mercadopago: Pick<ClienteMercadoPago, 'buscarPagosPorReferencia' | 'cancelar' | 'vencerPreferencia'>
  ahora: () => Date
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
 * Instante (ms) del pago más antiguo de la referencia, o `undefined` si ninguno trae un `date_created` legible. La
 * preferencia se crea ANTES que cualquier pago suyo (B-2846), así que su vencimiento (`transaction-initialize`:
 * creación + `EXPIRACION_PREFERENCIA_MS`) nunca es posterior a este instante + `EXPIRACION_PREFERENCIA_MS`.
 */
function primerPago(pagos: PagoMercadoPago[]): number | undefined {
  const fechas = pagos.map((p) => (typeof p.date_created === 'string' ? Date.parse(p.date_created) : Number.NaN)).filter(Number.isFinite)
  return fechas.length > 0 ? Math.min(...fechas) : undefined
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
 * pago sigue pendiente en MP y el operador puede reintentar.
 *
 * Idempotencia (revisión de seguridad, H1): las claves derivan del `idempotencyKey` del evento de Saleor, que se
 * repite en los reintentos de entrega y cambia en cada petición nueva; sin clave válida no se llama a MP.
 *
 * Antes de anular se VENCE la preferencia (`PUT /checkout/preferences/{psp}`, `expiration_date_to` = ahora; revisión
 * de seguridad, M1): si sigue vigente, el comprador podría pagarla después de la anulación. Si no se puede vencer
 * (psp sin forma de preferencia o MP falla), `CANCEL_FAILURE` sin anular nada. [NV] que una preferencia vencida deje
 * de admitir pagos ya iniciados; por eso la conciliación y la notificación marcan revisión humana si aparece un
 * cobro aprobado sobre una transacción anulada.
 *
 * B-2846: si la preferencia YA venció no se manda el PUT (MP puede rechazarlo con 4xx y la anulación quedaría siempre
 * en `CANCEL_FAILURE`, típico de un pago en efectivo pendiente días). El payload del evento solo trae `id` y
 * `pspReference` (ampliar la subscription exige reinstalar, B-406), así que el vencimiento se acota con lo que ya se
 * tiene: el `date_created` del pago más antiguo (`primerPago`) + `EXPIRACION_PREFERENCIA_MS` + `HOLGURA_RELOJ_MS` < ahora.
 * Es condición suficiente, no exacta: si el primer pago llegó tarde, la preferencia puede llevar hasta 30 min vencida
 * sin que se note, y entonces se sigue mandando el PUT como antes. El cuerpo del PUT es determinista para la misma
 * clave (`vencer-<clave>`): `expiration_date_to` = ese `date_created` (ya pasado), no `ahora`; sin fecha legible se
 * usa `ahora` como antes.
 */
export async function anularPago({ cuerpo, log, plazo }: ContextoFirmado, deps: DependenciasAnulacion) {
  const amount = importeDelEvento(cuerpo)
  // B-2877: psp sintético único por solicitud (Saleor deduplica por psp + tipo). Ni nulo ni el de la transacción:
  // dos fallos con importes distintos chocarían («already exists with different amount»).
  const fallo = (message: string) => ({
    result: 'CANCEL_FAILURE',
    ...(amount === undefined ? {} : { amount }),
    pspReference: referenciaFallida('CANCEL_FAILURE', cuerpo),
    message,
  })
  const claveSaleor = claveDeSaleor(cuerpo)
  if (claveSaleor === undefined) {
    log.error({}, 'Evento de anulación sin idempotencyKey válida: no se pide nada a Mercado Pago')
    return fallo(MENSAJE_SIN_CLAVE_IDEMPOTENCIA)
  }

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

  const inicio = primerPago(pagos)
  const ahora = deps.ahora()
  if (inicio !== undefined && inicio + EXPIRACION_PREFERENCIA_MS + HOLGURA_RELOJ_MS < ahora.getTime()) {
    log.info({}, 'La preferencia ya venció (primer pago + vigencia): no hace falta vencerla')
  } else {
    const psp = prop(prop(cuerpo, 'transaction'), 'pspReference')
    if (typeof psp !== 'string' || !PSP_PREFERENCIA.test(psp)) {
      log.error({ revisionHumana: true }, 'pspReference sin forma de preferencia: no se puede vencer; no se anula')
      return fallo(MENSAJE_ANULACION_FALLIDA)
    }
    try {
      // Nunca en el futuro: un `date_created` adelantado (reloj de MP) dejaría la preferencia viva unos minutos más.
      const venceEn = inicio === undefined || inicio > ahora.getTime() ? ahora : new Date(inicio)
      await deps.mercadopago.vencerPreferencia(psp, { venceEn, claveIdempotencia: `vencer-${claveSaleor}` }, plazo.signal)
    } catch (err) {
      log.error({ ...resumenError(err), abortado: plazo.signal.aborted }, 'No se pudo vencer la preferencia: CANCEL_FAILURE sin anular')
      return fallo(MENSAJE_ANULACION_FALLIDA)
    }
  }

  const anulados: string[] = []
  for (const p of anulables) {
    const id = String(p.id)
    try {
      const r = await deps.mercadopago.cancelar(id, { claveIdempotencia: `cancelacion-${claveSaleor}-${id}` }, plazo.signal)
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
