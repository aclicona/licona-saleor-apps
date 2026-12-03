import type { ConfigPagos } from '../config.js'
import { claveDeSaleor } from '../lib/clave-idempotencia.js'
import { clasificarMedio, mensajeMedioNoReembolsable, type MedioConsultado } from '../lib/medio-reembolsable.js'
import { ImporteInvalido, MONEDA_COP, pesosCopDesdeSaleor } from '../lib/money.js'
import { referenciaReembolsoSinId } from '../lib/referencia-reembolso.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import {
  MENSAJE_IMPORTE_INVALIDO,
  MENSAJE_MONEDA,
  MENSAJE_PAGO_AJENO,
  MENSAJE_PAGO_NO_REEMBOLSABLE,
  MENSAJE_PAGO_SIN_VERIFICAR,
  MENSAJE_REEMBOLSO_EXCEDE,
  MENSAJE_REEMBOLSO_NO_APROBADO,
  MENSAJE_REEMBOLSO_RECHAZADO,
  MENSAJE_REEMBOLSO_SIN_IDENTIFICAR,
  MENSAJE_REEMBOLSO_SIN_PAGO,
  MENSAJE_REEMBOLSO_SIN_TIEMPO,
  MENSAJE_REEMBOLSO_VARIOS_PAGOS,
  MENSAJE_SIN_CLAVE_IDEMPOTENCIA,
  importeDelEvento,
  respuestaFallo,
} from '../lib/respuestas.js'
import { MercadoPagoHttpError, MercadoPagoSinRespuesta, esRechazoDefinitivo } from '../mercadopago/error.js'
import { estadoParaLog } from '../mercadopago/estados.js'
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
  mercadopago: Pick<ClienteMercadoPago, 'obtenerPago' | 'reembolsar' | 'buscarPagosPorReferencia'>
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

type Identificacion = { tipo: 'pago'; idPago: string; consulta: Consulta } | { tipo: 'fallo'; message: string }

/**
 * El pago a reembolsar. Si el `pspReference` de la transacción es un id de pago (lo dejó `transaction-process`), ese.
 * Si no —es la PREFERENCIA—, se busca por `external_reference`: `transactionEventReport` no cambia el psp de una
 * transacción que ya lo tiene (`saleor/graphql/payment/mutations/transaction/transaction_event_report.py` del fork),
 * así que un cobro llegado por notificación (parte 4) o por la conciliación deja ahí la preferencia (revisión B-2822).
 * Varios aprobados → no se adivina cuál. La búsqueda trae los pagos completos: no hace falta otra consulta.
 */
async function identificarPago(ctx: ContextoFirmado, deps: DependenciasReembolso, psp: unknown, transactionId: unknown): Promise<Identificacion> {
  const { log, plazo } = ctx
  if (typeof psp === 'string' && ID_PAGO.test(psp)) return { tipo: 'pago', idPago: psp, consulta: await consultarPago(deps, psp, ctx) }
  let referencia: string
  try {
    referencia = referenciaParaMercadoPago(String(transactionId))
  } catch {
    log.warn({}, 'Reembolso sin pago en el pspReference y con un ID de transacción no derivable: no se pide nada')
    return { tipo: 'fallo', message: MENSAJE_REEMBOLSO_SIN_PAGO }
  }
  let pagos: PagoMercadoPago[]
  try {
    pagos = await deps.mercadopago.buscarPagosPorReferencia(referencia, AbortSignal.any([plazo.signal, AbortSignal.timeout(TOPE_CONSULTA_MS)]))
  } catch (err) {
    log.warn(resumenError(err), 'No se pudo buscar el pago a reembolsar: no se pide nada')
    return { tipo: 'fallo', message: MENSAJE_REEMBOLSO_SIN_IDENTIFICAR }
  }
  const aprobados = pagos.filter((p) => p.status === 'approved')
  if (aprobados.length === 0) {
    log.warn({}, 'Reembolso sin un pago aprobado en Mercado Pago (no hubo cobro): no se pide nada')
    return { tipo: 'fallo', message: MENSAJE_REEMBOLSO_SIN_PAGO }
  }
  if (aprobados.length > 1) {
    log.error({ pagos: aprobados.map((p) => p.id), revisionHumana: true }, 'Reembolso con varios pagos aprobados en la transacción: no se adivina cuál')
    return { tipo: 'fallo', message: MENSAJE_REEMBOLSO_VARIOS_PAGOS }
  }
  const pago = aprobados[0]!
  return { tipo: 'pago', idPago: String(pago.id), consulta: { tipo: 'pago', pago } }
}

/**
 * Consulta previa del pago con tope propio. Si falla, el handler falla CERRADO (`REFUND_FAILURE` «no se pudo verificar»,
 * hallazgo M2 de la revisión): sin ella no se comprueba que el pago sea de esta transacción ni su saldo.
 */
async function consultarPago(deps: DependenciasReembolso, idPago: string, { log, plazo }: ContextoFirmado): Promise<Consulta> {
  try {
    const signal = AbortSignal.any([plazo.signal, AbortSignal.timeout(TOPE_CONSULTA_MS)])
    return { tipo: 'pago', pago: await deps.mercadopago.obtenerPago(idPago, signal) }
  } catch (err) {
    log.warn(resumenError(err), 'No se pudo consultar el pago antes del reembolso: no se pide nada a Mercado Pago')
    return { tipo: 'desconocido' }
  }
}

/**
 * TRANSACTION_REFUND_REQUESTED con la App encendida (B-430 parte 5, B-2822). `POST /v1/payments/{id}/refunds` sobre el
 * pago del `pspReference` si es un id de pago, o sobre el ÚNICO pago aprobado de la `external_reference` si el psp es
 * la preferencia (`identificarPago`).
 *
 * | Caso | Respuesta |
 * |---|---|
 * | importe con decimales reales o moneda ≠ COP | `REFUND_FAILURE` sin red |
 * | psp de preferencia: ningún pago aprobado, varios (revisión humana) o la búsqueda falla | `REFUND_FAILURE` sin crear nada |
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
 * `X-Idempotency-Key` = `reembolso-<idempotencyKey del evento>` (Saleor ≥ 3.23; `lib/clave-idempotencia.ts`): los
 * reintentos de entrega de Saleor traen la misma clave y no reembolsan dos veces; un reembolso pedido otra vez trae
 * otra (dos parciales del mismo importe son legítimos). Sin clave válida → `REFUND_FAILURE` sin red (revisión H1).
 * Si la consulta previa del pago falla → `REFUND_FAILURE` «no se pudo verificar» (revisión M2).
 */
export async function reembolsarPago(ctx: ContextoFirmado, deps: DependenciasReembolso) {
  const { cuerpo, log, plazo } = ctx
  const transactionId = prop(prop(cuerpo, 'transaction'), 'id')
  const psp = prop(prop(cuerpo, 'transaction'), 'pspReference')
  const action = prop(cuerpo, 'action')
  const moneda = prop(action, 'currency')
  const amount = importeDelEvento(cuerpo)
  const fallo = (message: string, extra: Record<string, unknown> = {}) => ({
    result: 'REFUND_FAILURE',
    ...(amount === undefined ? {} : { amount }),
    ...extra,
    message,
  })

  const claveSaleor = claveDeSaleor(cuerpo)
  if (claveSaleor === undefined) {
    log.error({}, 'Evento de reembolso sin una idempotencyKey válida de Saleor: no se fabrica una clave (doble reembolso en reintentos)')
    return fallo(MENSAJE_SIN_CLAVE_IDEMPOTENCIA)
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
  const identificado = await identificarPago(ctx, deps, psp, transactionId)
  if (identificado.tipo === 'fallo') return fallo(identificado.message)
  const { idPago, consulta } = identificado
  const plog = log.child({ pagoMercadoPago: idPago })

  if (consulta.tipo !== 'pago') return fallo(MENSAJE_PAGO_SIN_VERIFICAR)
  const { pago } = consulta
  const medio: MedioConsultado = clasificarMedio(pago)
  plog.info({ estado: estadoParaLog(pago.status), medio: medio.medio ?? null }, 'Pago consultado antes del reembolso')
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
    plog.warn({ estado: estadoParaLog(pago.status) }, 'Pago no aprobado en Mercado Pago: no se pide el reembolso')
    return fallo(MENSAJE_PAGO_NO_REEMBOLSABLE)
  }
  if (medio.veredicto === 'no_reembolsable') {
    plog.warn({ medio: medio.medio, amount }, 'Medio sin reembolso por API: no se pide a Mercado Pago')
    return fallo(mensajeMedioNoReembolsable(medio))
  }
  const cobrado = pago.transaction_amount
  const reembolsado = pago.transaction_amount_refunded ?? 0
  if (typeof cobrado !== 'number') {
    plog.warn({}, 'Pago sin importe cobrado legible: no se puede verificar el saldo; no se pide nada')
    return fallo(MENSAJE_PAGO_SIN_VERIFICAR)
  }
  if (pesos > cobrado - reembolsado) {
    plog.warn({ amount, cobrado, reembolsado }, 'Reembolso mayor que el saldo reembolsable: no se pide')
    return fallo(MENSAJE_REEMBOLSO_EXCEDE)
  }
  const total = reembolsado === 0 && pesos === cobrado

  // La consulta previa pudo agotar el plazo: sin tiempo NO se crea nada, y eso sí es un fallo cierto (nada existe en
  // Mercado Pago). Crear con la señal ya abortada solo fabricaría un «desconocido» falso.
  if (plazo.signal.aborted || plazo.restanteMs() <= 0) {
    plog.warn({ amount }, 'Plazo agotado antes de crear el reembolso: no se pide nada a Mercado Pago')
    return fallo(MENSAJE_REEMBOLSO_SIN_TIEMPO)
  }

  const clave = `reembolso-${claveSaleor}`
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
    return { pspReference: referenciaReembolsoSinId(idPago, claveSaleor) }
  }
}

/** TRANSACTION_REFUND_REQUESTED: apagada responde `REFUND_FAILURE` fijo (parte 1); encendida reembolsa (parte 5). */
export function crearManejadorTransactionRefund(config: ConfigPagos, deps?: DependenciasReembolso): Manejador {
  const webhook = 'transaction-refund-requested'
  if (!config.activa || !deps) return crearManejadorApagado(webhook, config, (cuerpo) => respuestaFallo('REFUND_FAILURE', cuerpo))
  return crearManejadorFirmado(webhook, (ctx) => reembolsarPago(ctx, deps))
}
