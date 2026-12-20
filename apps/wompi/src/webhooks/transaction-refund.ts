import { randomUUID } from 'node:crypto'
import type { FastifyRequest, FastifyReply } from 'fastify'
import { verifySaleorWebhook, SaleorWebhookError, crearPlazo } from '@licona/webhook-utils'
import { wompiClient, type WompiClient } from '../lib/wompi-client.js'
import { copToCents } from '../lib/money.js'
import { camposDeCorrelacion } from '../lib/correlacion.js'
import { esRechazoDefinitivo, mensajeDeRechazoReembolso, WompiHttpError } from '../lib/wompi-error.js'
import { clasificarMedio, mensajeMedioNoReembolsable, type MedioConsultado } from '../lib/medio-reembolsable.js'
import { PLAZO_GLOBAL_MS } from '../lib/plazo.js'
import { SEPARADOR_REEMBOLSO_SIN_ID, referenciaReembolsoFallido } from '../lib/referencia-reembolso.js'

interface TransactionRefundPayload {
  transaction: { id: string; pspReference: string }
  action: { amount: number }
}

/** Sondeo del estado del reembolso: 6 x 1,5 s = 9 s, bajo los 18 s de Saleor. */
const MAX_SONDEOS = 6
const INTERVALO_SONDEO_MS = 1500

// Estados no finales de un reembolso en Wompi (B-2523): se responde sin `result` final.
const esPendiente = (status: string | undefined): boolean => status === 'PENDING' || status === 'PROCESSING'

export { PLAZO_GLOBAL_MS }

/** Tope propio de la consulta previa del medio de pago (B-2686): deja plazo para crear y sondear el reembolso. */
const TOPE_CONSULTA_MS = 4000

/**
 * Consulta el medio de pago antes de reembolsar (B-2686). Es una ayuda: si falla (timeout, 5xx, 404, forma rara)
 * se responde `desconocido` y el reembolso se intenta como siempre. Al log van solo campos saneados; del error,
 * solo su nombre y status (un fallo de parseo cita el cuerpo, que trae datos del comprador).
 */
async function consultarMedio(
  cliente: WompiClient,
  pspReference: string,
  plazo: AbortSignal,
  log: FastifyRequest['log'],
): Promise<MedioConsultado> {
  try {
    const senal = AbortSignal.any([plazo, AbortSignal.timeout(TOPE_CONSULTA_MS)])
    const consulta = clasificarMedio(await cliente.getTransaction(pspReference, senal), pspReference)
    const { medio, tipoTarjeta, desembolsada } = consulta
    log.info({ medio, tipoTarjeta, desembolsada }, 'Medio de pago consultado antes del reembolso')
    return consulta
  } catch (error) {
    log.warn(
      {
        motivo: error instanceof Error ? error.name : typeof error,
        status: error instanceof WompiHttpError ? error.status : undefined,
      },
      'No se pudo consultar el medio de pago; se intenta el reembolso',
    )
    return { veredicto: 'desconocido', desembolsada: false }
  }
}

export async function transactionRefundHandler(req: FastifyRequest, reply: FastifyReply) {
  // El plazo global cuenta desde la llegada de la petición: Saleor ya está contando sus 18 s, y la
  // descarga del JWKS al verificar la firma (timeout de jose: 5 s) también consume ese margen.
  const plazo = crearPlazo(PLAZO_GLOBAL_MS, 'Plazo global del reembolso agotado')
  // Logger de la petición con las claves canónicas ya puestas: todo lo que se
  // escriba a partir de aquí las lleva sin repetirlas a mano. Se construye ANTES
  // de verificar la firma para que también quede constancia de lo que se rechaza.
  const log = req.log.child({ webhook: 'transaction-refund-requested', ...camposDeCorrelacion(req.body) })
  log.info('Webhook de Saleor recibido')

  try {
    // B-1109: la firma en frío (primer fetch del JWKS) es el tramo del plazo que no se veía en logs.
    const inicioFirma = Date.now()
    await verifySaleorWebhook((req as any).rawBody, req.headers['saleor-signature'] as string, process.env.SALEOR_API_URL ?? '')
    log.info({ firmaMs: Date.now() - inicioFirma, restanteMs: plazo.restanteMs() }, 'Firma verificada')
  } catch (e) {
    // `reason` distingue "clave rotada, se resuelve sola" de "alguien está
    // probando suerte": son incidentes distintos y sin esto se ven igual.
    if (e instanceof SaleorWebhookError) log.warn({ motivo: e.reason }, e.message)
    else log.warn({ error: String(e) }, 'Fallo inesperado verificando la firma de Saleor')
    return reply.status(401).send({ error: 'Invalid signature' })
  }

  const { transaction, action } = req.body as TransactionRefundPayload
  if (!transaction.pspReference) {
    log.warn('Sin pspReference en el payload: no hay transacción de Wompi que reembolsar')
    // B-2863: todo REFUND_FAILURE sin reembolso en Wompi lleva una referencia sintética única (ver referencia-reembolso.ts).
    return reply.send({
      result: 'REFUND_FAILURE',
      amount: action.amount,
      pspReference: referenciaReembolsoFallido(undefined),
      message: 'Sin pspReference',
    })
  }

  // Id del reembolso en Wompi, en cuanto se conoce: si algo falla después, el
  // reembolso YA existe y ese id es el pspReference de la respuesta no final.
  let refundId: string | undefined
  // Solo con evidencia de la consulta previa: decide cómo se traduce un 422 (B-2686).
  let medioConsultado: MedioConsultado = { veredicto: 'desconocido', desembolsada: false }
  // Una sola señal (`plazo.signal`) para todas las llamadas a Wompi (la consulta previa usa una derivada con
  // tope propio): cada una usa, de hecho, el tiempo restante. El temporizador nace al leerla por primera vez (los return tempranos de arriba no dejan
  // nada vivo) y el `finally` de abajo lo limpia en todos los caminos posteriores.
  try {
    // Si la verificación ya consumió todo el plazo NO se llama a Wompi: antes de crear no hay nada creado,
    // y se responde por el camino no final de B-1071 (sin `result`, referencia sin-id), nunca REFUND_FAILURE.
    if (plazo.restanteMs() <= 0) throw new Error('Plazo global agotado antes de crear el reembolso')
    const cliente = wompiClient()
    const consulta = await consultarMedio(cliente, transaction.pspReference, plazo.signal, log)
    if (plazo.restanteMs() <= 0) throw new Error('Plazo global agotado antes de crear el reembolso')
    // Wompi solo reembolsa por API tarjetas de crédito (B-2686): fallo cierto, sin pedir nada. Misma forma que
    // un rechazo al crear (referencia sintética `reembolso-fallido`, B-2863): no hay reembolso en Wompi.
    if (consulta.veredicto === 'no_reembolsable') {
      log.warn({ medio: consulta.medio, amount: action.amount }, 'Medio sin reembolso por API: no se pide a Wompi')
      return reply.send({
        result: 'REFUND_FAILURE',
        amount: action.amount,
        pspReference: referenciaReembolsoFallido(transaction.pspReference),
        message: mensajeMedioNoReembolsable(consulta),
      })
    }
    medioConsultado = consulta
    // B-2856: el id de Saleor de la transacción va como etiqueta `references` (V2 de reembolsos de Wompi).
    let refund = await cliente.refundTransaction(
      transaction.pspReference,
      copToCents(action.amount),
      plazo.signal,
      transaction.id,
    )
    // Una respuesta sin `id` es id desconocido, no la cadena "undefined".
    if (refund.id != null) refundId = String(refund.id)
    log.info({ refundId: refund.id, estadoRefund: refund.status }, 'Reembolso creado en Wompi')
    if (refundId === undefined) throw new Error('Wompi creó el reembolso sin devolver id')

    // En producción Wompi crea el reembolso en PENDING y lo aprueba unos segundos después; en el sandbox
    // V2 (B-2856) llega ya APPROVED o DECLINED y el bucle no sondea.
    // Se sondea dentro del presupuesto del webhook síncrono de Saleor (18 s de
    // espera de respuesta: WEBHOOK_WAITING_FOR_RESPONSE_TIMEOUT).
    for (let i = 0; i < MAX_SONDEOS && esPendiente(refund.status); i++) {
      // Sin tiempo para esperar y sondear dentro del plazo: se omite y se responde no final con el id ya conocido.
      if (plazo.restanteMs() <= INTERVALO_SONDEO_MS) {
        log.warn({ refundId, restanteMs: plazo.restanteMs() }, 'Plazo global casi agotado: se omite el sondeo del reembolso')
        break
      }
      await new Promise((r) => setTimeout(r, INTERVALO_SONDEO_MS))
      refund = await cliente.getRefund(refundId, plazo.signal)
    }

    const pspReference = String(refund.id)
    if (refund.status === 'APPROVED') {
      return reply.send({ result: 'REFUND_SUCCESS', amount: action.amount, pspReference })
    }
    if (esPendiente(refund.status)) {
      // B-2523: PROCESSING es intermedio (el dinero aún puede devolverse): nunca REFUND_FAILURE.
      // SEGUIMIENTO PENDIENTE: el esquema síncrono de Saleor solo admite
      // REFUND_SUCCESS/REFUND_FAILURE; responder solo con `pspReference` (sin
      // `result`) lo trata como asíncrono: queda en REFUND_REQUEST a la espera
      // de un `transactionEventReport`: lo envía el evento `refund.updated` (B-2525)
      // o, como red de seguridad, la conciliación de reembolsos (B-1077).
      log.warn({ refundId: refund.id }, 'Reembolso pendiente en Wompi, revisar')
      return reply.send({ pspReference })
    }
    log.warn({ refundId: refund.id, estadoRefund: refund.status }, 'Wompi no aprobó el reembolso')
    return reply.send({
      result: 'REFUND_FAILURE',
      amount: action.amount,
      pspReference,
      message: refund.status_message ?? `Reembolso ${refund.status} en Wompi`,
    })
  } catch (error) {
    // Rechazo cierto: un 4xx de validación al CREAR el reembolso (aún sin id).
    // Es la única vía hacia REFUND_FAILURE desde el catch.
    if (!refundId && esRechazoDefinitivo(error)) {
      log.error({ err: error, status: error.status, amount: action.amount }, 'Wompi rechazó crear el reembolso')
      return reply.send({
        result: 'REFUND_FAILURE',
        amount: action.amount,
        pspReference: referenciaReembolsoFallido(transaction.pspReference),
        message: mensajeDeRechazoReembolso(error, medioConsultado, transaction.pspReference),
      })
    }
    // B-1071: REFUND_FAILURE es final en Saleor. Un timeout, un fallo de red, un
    // 5xx o un fallo al sondear DESPUÉS de crear dejan el estado DESCONOCIDO (el
    // reembolso pudo crearse y el dinero moverse): marcarlo fallido invita a
    // reintentarlo y reembolsar dos veces. Saleor no tiene `result` no final en
    // la respuesta síncrona; omitirlo + `pspReference` = respuesta asíncrona, que
    // deja el evento REFUND_REQUEST. Sin id de reembolso (timeout en la propia
    // creación) se genera una referencia ÚNICA por petición: el esquema asíncrono
    // exige una y sin ella Saleor registraría un REFUND_FAILURE. No se reutiliza
    // la de la transacción: Saleor guarda un solo `request` por pspReference, así
    // que dos reembolsos pendientes con la misma referencia contarían como uno.
    // Un aborto por plazo es esperable y ya está contemplado: warn; cualquier otro fallo, error.
    const nivel = plazo.signal.aborted ? 'warn' : 'error'
    log[nivel](
      { err: error, refundId, amount: action.amount },
      'Estado del reembolso en Wompi desconocido; se responde sin resultado final (REFUND_REQUEST) para no cerrarlo como fallido',
    )
    return reply.send({ pspReference: refundId ?? `${transaction.pspReference}${SEPARADOR_REEMBOLSO_SIN_ID}${randomUUID()}` })
  } finally {
    plazo.limpiar()
  }
}
