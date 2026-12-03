import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify'
import type { ConfigPagos } from '../config.js'
import { MONEDA_COP, pesosCopDesdeSaleor } from '../lib/money.js'
import { transactionIdDesdeReferencia } from '../lib/referencia.js'
import { accionesParaResultado } from '../lib/respuestas.js'
import {
  CODIGO_IMPORTE_INCONSISTENTE,
  CODIGO_TRANSACCION_INEXISTENTE,
  SaleorNoAtendio,
  type ClienteSaleor,
  type EventoSaleor,
} from '../lib/saleor-client.js'
import { MercadoPagoHttpError, MercadoPagoSinRespuesta, esRechazoDefinitivo } from '../mercadopago/error.js'
import { resultadoParaEstado } from '../mercadopago/estados.js'
import { CABECERA_FIRMA, CABECERA_REQUEST_ID, verificarFirmaMercadoPago } from '../mercadopago/firma.js'
import type { ClienteMercadoPago, PagoMercadoPago } from '../mercadopago/tipos.js'
import type { Manejador } from './manejador-firmado.js'

/**
 * Notificaciones de Mercado Pago — `POST /api/webhooks/mercadopago-incoming` (B-430 parte 4, B-2821).
 *
 * Es la `notification_url` que la parte 3 pone en cada preferencia. Mercado Pago avisa `?data.id=<pago>&type=payment`
 * firmado con `x-signature` (formato en `docs/mercadopago-estados.md` § Firma). **El cuerpo nunca es la verdad**: tras
 * validar la firma se consulta `GET /v1/payments/{data.id}` con el `data.id` FIRMADO (el de la query) y lo único que
 * puede acabar en Saleor sale de esa respuesta.
 *
 * Semántica de entrega (la de `apps/wompi/src/webhooks/wompi-incoming.ts`): síncrona, sin cola ni deduplicación
 * propias. El reintento de Mercado Pago es la cola (15 min, 30 min, 6 h, 48 h, 96 h…) y la idempotencia es de Saleor
 * (`transactionEventReport` deduplica por transacción + `pspReference` + tipo + importe). Regla del status:
 * ¿un reintento IDÉNTICO puede tener éxito sin que cambie nada? sí → 5xx; no → 2xx + log.
 *
 * | Caso | Respuesta |
 * |---|---|
 * | `MERCADOPAGO_ACTIVA` apagada | 503, sin red ni firma: si llegara una notificación de un pago real, MP la reintenta hasta que se encienda |
 * | Sin `SALEOR_API_URL`/`SALEOR_APP_TOKEN` (arranque degradado) | 503 |
 * | `type` distinto de `payment` (`merchant_order`, …) | 200 sin efecto (ni firma ni red: no hace nada) |
 * | Firma inválida | 401 + revisión humana, sin consultar a Mercado Pago |
 * | MP sin respuesta, 5xx, 408/429, cuerpo raro o nuestras credenciales rechazadas (401/403) | 500 (MP reintenta) |
 * | MP rechaza la consulta (otro 4xx, p. ej. 404) o el `data.id` firmado no es numérico | 200 + revisión humana: ningún reintento converge |
 * | `approved` de una transacción que ya tiene otro `CHARGE_SUCCESS` (otro pago) | se reporta + revisión humana (posible doble cobro) |
 * | Pago no `approved` | 200 sin reportar (ver «Estados» abajo) |
 * | `approved` con referencia ajena, moneda no COP o importe distinto del pedido | 200 + revisión humana, sin reportar |
 * | Saleor sin respuesta / token rechazado | 500 (MP reintenta) |
 * | `approved` y todo cuadra | `CHARGE_SUCCESS` con `pspReference` = id del pago → 200 |
 *
 * **`pspReference` e importe (traspaso de la parte 3):** `transaction-process` responde `CHARGE_SUCCESS` con
 * `pspReference` = id del pago y `amount` = `action.amount`. Aquí se reporta el MISMO psp y el MISMO importe (el del
 * evento `CHARGE_REQUEST` de la transacción, que es el `action.amount` con el que Saleor inició la sesión), no el
 * de Mercado Pago: así Saleor ve un duplicado (`alreadyProcessed`) y no registra dos cobros. El de Mercado Pago solo
 * se usa para contrastar (en pesos enteros, `pesosCopDesdeSaleor`).
 *
 * **Estados:** solo `approved` se reporta. `rejected` NO es fallo: el comprador puede reintentar sobre la MISMA
 * preferencia (ruling de Fable; `transaction-process` responde «reintente» con la misma url) y `CHARGE_FAILURE` es
 * final en Saleor. Por lo mismo `cancelled` tampoco se reporta (en la parte 3 process tampoco lo hace): la
 * transacción la cierran el pago aprobado o la conciliación al vencer la preferencia (parte 5). `pending`,
 * `in_process` y `authorized` no son terminales. `refunded`, `in_mediation` y `charged_back` → revisión humana (el
 * reembolso es la parte 5). Un estado desconocido → aviso, sin reportar.
 *
 * Repeticiones: `ts` de la firma no se acota. Una notificación repetida solo provoca otra consulta a Mercado Pago y,
 * a lo sumo, un reporte idempotente; acotar la ventana sin conocer cómo firma MP sus reintentos ([NV]) podría
 * rechazar reintentos legítimos.
 *
 * Logs: id del pago (el de Mercado Pago), estado, importe y motivo. Nunca el cuerpo, las cabeceras, la firma ni datos
 * del pagador (`candado-logs.test.ts`).
 */

/** Presupuesto total del handler: Mercado Pago corta a los 22 s y entonces reintenta sin que la App clasifique nada. */
export const PLAZO_NOTIFICACION_MS = 18_000

/** Tipo de notificación que esta App atiende. */
export const TIPO_PAGO = 'payment'

/** Mensaje del evento en Saleor (fijo: puede verse en el Dashboard). */
export const MENSAJE_EVENTO_APROBADO = 'Mercado Pago: approved'

/** Estados que no se reportan y no piden a nadie: llegará otra notificación o lo cerrará la conciliación. */
const SIN_EFECTO: ReadonlySet<string> = new Set(['pending', 'in_process', 'authorized', 'rejected', 'cancelled'])

const MAX_VALOR_LOG = 64

export interface DependenciasNotificaciones {
  mercadopago: ClienteMercadoPago
  /** `null` si falta `SALEOR_API_URL` o `SALEOR_APP_TOKEN` (arranque degradado → 503). */
  saleor: () => ClienteSaleor | null
  webhookSecret: string
}

type Log = FastifyBaseLogger

/** Un valor de la query apto para el log: cadena corta o nada (lo manda un tercero antes de verificar). */
function valorCorto(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_VALOR_LOG ? v : undefined
}

function cabecera(req: FastifyRequest, nombre: string): string | undefined {
  const v = req.headers[nombre]
  return Array.isArray(v) ? undefined : v
}

const ok = (reply: FastifyReply) => reply.status(200).send({ ok: true })

/**
 * Lo que se loguea de un error: clase y, si los hay, status y si se abortó. Nunca el objeto entero (B-2821, revisión
 * de seguridad): `MercadoPagoHttpError.cuerpo` es la respuesta de MP sin validar y podría traer datos del pagador.
 * El mensaje solo viaja en `SaleorNoAtendio`, cuyos textos son fijos.
 */
function resumenError(err: unknown): Record<string, unknown> {
  if (err instanceof MercadoPagoHttpError) return { tipo: err.name, status: err.status }
  if (err instanceof MercadoPagoSinRespuesta) return { tipo: err.name, abortada: err.abortada }
  if (err instanceof SaleorNoAtendio) return { tipo: err.name, motivo: err.message }
  return { tipo: err instanceof Error ? err.name : typeof err }
}

/** Importe que Saleor pidió cobrar: el de los `CHARGE_REQUEST` de la transacción. Ambiguo o ausente → `undefined`. */
function importePedido(eventos: EventoSaleor[]): EventoSaleor | undefined {
  const solicitudes = eventos.filter((e) => e.type === 'CHARGE_REQUEST')
  const distintos = new Set(solicitudes.map((e) => `${e.amount}|${e.currency}`))
  return distintos.size === 1 ? solicitudes[0] : undefined
}

/** ¿El importe de la solicitud de Saleor, en pesos enteros, es exactamente el cobrado por Mercado Pago? */
function cuadra(solicitud: EventoSaleor, pago: PagoMercadoPago): boolean {
  try {
    return pago.currency_id === MONEDA_COP && pesosCopDesdeSaleor(solicitud.amount, solicitud.currency) === pago.transaction_amount
  } catch {
    return false
  }
}

/** Fallo al consultar el pago: 500 si un reintento puede converger, 200 + revisión humana si no. */
function falloAlConsultarPago(reply: FastifyReply, log: Log, err: unknown) {
  if (err instanceof MercadoPagoHttpError && (err.status === 401 || err.status === 403)) {
    log.error(
      { status: err.status, revisionHumana: true },
      'Mercado Pago rechazó nuestras credenciales al consultar el pago: rotar MERCADOPAGO_ACCESS_TOKEN. Se responde 500 para que reintente',
    )
    return reply.status(500).send({ error: 'No se pudo consultar el pago' })
  }
  // `validarIdPago` lanza `TypeError` antes de hacer red si el `data.id` firmado no es numérico: tampoco converge.
  if (err instanceof TypeError) {
    log.error(
      { ...resumenError(err), revisionHumana: true },
      'Notificación firmada con un data.id que no es un id de pago válido: no se consulta ni se reporta. Revisión humana',
    )
    return ok(reply)
  }
  if (esRechazoDefinitivo(err)) {
    log.error(
      { status: err.status, revisionHumana: true },
      'Mercado Pago rechazó la consulta de un pago con notificación firmada: ningún reintento converge, no se reporta. Revisión humana',
    )
    return ok(reply)
  }
  log.warn(resumenError(err), 'No se pudo consultar el pago en Mercado Pago: se responde 500 para que reintente; no se reporta a Saleor')
  return reply.status(500).send({ error: 'No se pudo consultar el pago' })
}

function falloDeSaleor(reply: FastifyReply, log: Log, err: unknown) {
  if (err instanceof SaleorNoAtendio && err.autenticacion) {
    log.error(
      { ...resumenError(err), revisionHumana: true },
      'Saleor rechazó la autenticación de la App: rotar SALEOR_APP_TOKEN; el siguiente reintento de Mercado Pago entrará solo',
    )
  } else {
    log.warn(resumenError(err), 'Saleor no atendió (transitorio): se responde 500 para que Mercado Pago reintente')
  }
  return reply.status(500).send({ error: 'No se pudo reportar el pago a Saleor' })
}

/** Pago `approved`: contrastes y reporte a Saleor. */
async function reportarAprobado(
  reply: FastifyReply,
  log: Log,
  pago: PagoMercadoPago,
  saleor: ClienteSaleor,
  signal: AbortSignal,
) {
  const pspReference = String(pago.id)
  const importeMp = pago.transaction_amount
  const transactionId = transactionIdDesdeReferencia(pago.external_reference)
  if (!transactionId) {
    log.fatal(
      { importe: importeMp, revisionHumana: true },
      'Pago APROBADO cuya external_reference no es de esta App: cobro sin transacción a la que acreditarlo. No se reporta',
    )
    return ok(reply)
  }
  const tlog = log.child({ transactionId })
  if (pago.currency_id !== MONEDA_COP) {
    tlog.fatal({ moneda: valorCorto(pago.currency_id) ?? null, importe: importeMp, revisionHumana: true }, 'Pago APROBADO en una moneda distinta de COP: no se reporta')
    return ok(reply)
  }

  let eventos: EventoSaleor[] | null
  try {
    eventos = await saleor.obtenerEventosTransaccion(transactionId, signal)
  } catch (err) {
    return falloDeSaleor(reply, tlog, err)
  }
  if (eventos === null) {
    tlog.fatal({ importe: importeMp, revisionHumana: true }, 'Pago APROBADO de una transacción que Saleor no reconoce: no queda acreditado. No se reporta')
    return ok(reply)
  }
  const solicitud = importePedido(eventos)
  if (!solicitud || !cuadra(solicitud, pago)) {
    tlog.fatal(
      { importe: importeMp, importeSaleor: solicitud?.amount ?? null, monedaSaleor: solicitud?.currency ?? null, revisionHumana: true },
      'Pago APROBADO cuyo importe no coincide con lo que Saleor pidió cobrar (o no hay un único importe pedido): no se reporta como cobro',
    )
    return ok(reply)
  }

  // Segundo pago aprobado de la misma transacción (el comprador pagó dos veces la preferencia): se reporta igual —el
  // dinero queda visible en Saleor y se puede reembolsar desde allí— pero una persona tiene que mirarlo.
  const otrosCobros = eventos.filter((e) => e.type === 'CHARGE_SUCCESS' && e.pspReference !== null && e.pspReference !== pspReference)
  if (otrosCobros.length > 0) {
    tlog.fatal(
      { importe: importeMp, otrosPagos: otrosCobros.map((e) => e.pspReference), revisionHumana: true },
      'Segundo pago aprobado en la misma transacción: se reporta (queda visible y reembolsable en Saleor). Posible doble cobro',
    )
  }

  // Cobro aprobado sobre una transacción ya ANULADA (revisión de seguridad de la parte 5, M1): la anulación vence la
  // preferencia, pero [NV] que MP rechace un pago ya iniciado. Se reporta igual (el dinero queda visible y reembolsable
  // en Saleor) y una persona tiene que mirarlo: nunca en silencio.
  if (eventos.some((e) => e.type === 'CANCEL_SUCCESS')) {
    tlog.fatal({ importe: importeMp, revisionHumana: true }, 'Pago APROBADO sobre una transacción anulada: se reporta; hay que reembolsarlo')
  }

  let resultado
  try {
    resultado = await saleor.reportarEvento(
      {
        transactionId,
        type: 'CHARGE_SUCCESS',
        amount: solicitud.amount,
        pspReference,
        message: MENSAJE_EVENTO_APROBADO,
        availableActions: accionesParaResultado('CHARGE_SUCCESS'),
      },
      signal,
    )
  } catch (err) {
    return falloDeSaleor(reply, tlog, err)
  }

  const codigos = resultado.errors.map((e) => e.code)
  if (codigos.includes(CODIGO_IMPORTE_INCONSISTENTE) || codigos.includes(CODIGO_TRANSACCION_INEXISTENTE)) {
    tlog.fatal(
      { codigos, importe: importeMp, revisionHumana: true },
      'Saleor rechazó el CHARGE_SUCCESS de un pago APROBADO (importe distinto ya registrado o transacción inexistente). Permanente: revisión humana',
    )
  } else if (codigos.length > 0) {
    tlog.error({ codigos, revisionHumana: true }, 'Saleor rechazó el evento por un error de negocio. Permanente: no se pide reintento')
  } else if (resultado.alreadyProcessed) {
    tlog.info({ estado: pago.status }, 'Cobro ya registrado en Saleor (alreadyProcessed): la notificación convergió sin duplicar')
  } else {
    tlog.info({ estado: pago.status, importe: importeMp }, 'CHARGE_SUCCESS reportado a Saleor')
  }
  return ok(reply)
}

/** Clasifica el pago real por su estado: solo `approved` sigue hacia Saleor. */
async function procesarPago(reply: FastifyReply, log: Log, pago: PagoMercadoPago, saleor: ClienteSaleor, signal: AbortSignal) {
  const decision = resultadoParaEstado(pago.status)
  if (decision.tipo === 'evento' && decision.evento === 'CHARGE_SUCCESS') return reportarAprobado(reply, log, pago, saleor, signal)
  if (SIN_EFECTO.has(pago.status)) {
    log.info({ estado: pago.status }, 'Pago no aprobado: no se reporta (no es final; lo cierra otro aviso o la conciliación)')
    return ok(reply)
  }
  if (decision.tipo === 'desconocido') {
    log.warn({ estado: valorCorto(pago.status) ?? null }, 'Estado de pago de Mercado Pago desconocido: no se reporta')
    return ok(reply)
  }
  log.error({ estado: pago.status, revisionHumana: true }, 'Pago devuelto, en disputa o con contracargo: no se traduce solo. Revisión humana')
  return ok(reply)
}

export function crearManejadorNotificaciones(config: ConfigPagos, deps?: DependenciasNotificaciones): Manejador {
  return async function manejadorNotificaciones(req, reply) {
    const query = (req.query ?? {}) as Record<string, unknown>
    const dataId = query['data.id']
    const log = req.log.child({ webhook: 'mercadopago-incoming', pagoMercadoPago: valorCorto(dataId) ?? null })

    if (!config.activa || !deps) {
      log.info({ estado: 'apagada' }, 'Notificación de Mercado Pago con la App apagada: 503, Mercado Pago la reintentará')
      return reply.status(503).send({ error: 'Mercado Pago apagado' })
    }
    const saleor = deps.saleor()
    if (!saleor) {
      log.warn('Notificación de Mercado Pago sin la App registrada en Saleor (falta SALEOR_APP_TOKEN o SALEOR_API_URL): 503')
      return reply.status(503).send({ error: 'App no registrada en Saleor' })
    }
    if (query.type !== TIPO_PAGO) {
      log.info({ tipo: valorCorto(query.type) ?? null }, 'Notificación de Mercado Pago que no es de un pago: sin efecto')
      return ok(reply)
    }

    const firma = verificarFirmaMercadoPago({
      cabeceraFirma: cabecera(req, CABECERA_FIRMA),
      requestId: cabecera(req, CABECERA_REQUEST_ID),
      dataId,
      secreto: deps.webhookSecret,
    })
    if (!firma.valido) {
      log.error({ motivo: firma.motivo, revisionHumana: true }, 'Firma de Mercado Pago inválida: notificación rechazada sin consultar el pago')
      return reply.status(401).send({ error: 'Firma inválida' })
    }

    const signal = AbortSignal.timeout(PLAZO_NOTIFICACION_MS)
    let pago: PagoMercadoPago
    try {
      pago = await deps.mercadopago.obtenerPago(String(dataId), signal)
    } catch (err) {
      return falloAlConsultarPago(reply, log, err)
    }
    if (String(pago.id) !== dataId) {
      log.error({ revisionHumana: true }, 'Mercado Pago devolvió un pago con otro id que el notificado: no se reporta')
      return ok(reply)
    }
    return procesarPago(reply, log, pago, saleor, signal)
  }
}
