import type { FastifyRequest, FastifyReply } from 'fastify'
import { verifySaleorWebhook, SaleorWebhookError, crearPlazo } from '@licona/webhook-utils'
import { wompiClient } from '../lib/wompi-client.js'
import { accionesParaResultado } from '../lib/acciones.js'
import { camposDeCorrelacion } from '../lib/correlacion.js'
import { copToCents } from '../lib/money.js'
import { referenciaParaWompi } from '../lib/referencia.js'
import { buscarPorReferencia } from '../lib/buscar-por-referencia.js'
import { conDetalleMedioPago } from '../lib/detalle-medio-pago.js'

/** Mensaje fijo hacia Saleor (B-1060) cuando sin pspReference no se localiza una transacción única en Wompi. */
const MENSAJE_SIN_PSP_DESCONOCIDO = 'Estado del pago desconocido: se resolverá con el aviso de Wompi o por revisión'

interface TransactionProcessPayload {
  transaction: { id: string; pspReference: string }
  action: { amount: number }
}

// Mismo criterio que en `wompi-incoming.ts`: `VOIDED → CHARGE_FAILURE` es
// deliberado (revierte el cobro aprobado previo por compartir `pspReference`);
// no cambiarlo a CANCEL. Estados de Wompi en `docs/wompi-estados.md`.
const WOMPI_STATUS_MAP: Record<string, string> = {
  APPROVED: 'CHARGE_SUCCESS',
  DECLINED: 'CHARGE_FAILURE',
  ERROR: 'CHARGE_FAILURE',
  VOIDED: 'CHARGE_FAILURE',
  PENDING: 'CHARGE_ACTION_REQUIRED',
}

export async function transactionProcessHandler(req: FastifyRequest, reply: FastifyReply) {
  // El plazo global cuenta desde la llegada de la petición (B-1080): Saleor ya está contando sus 18 s, y
  // la verificación de la firma (JWKS, hasta 5 s) más el timeout propio de Wompi (15 s) los superaban.
  const plazo = crearPlazo()
  // Logger de la petición con las claves canónicas ya puestas: todo lo que se
  // escriba a partir de aquí las lleva sin repetirlas a mano. Se construye ANTES
  // de verificar la firma para que también quede constancia de lo que se rechaza.
  const log = req.log.child({ webhook: 'transaction-process-session', ...camposDeCorrelacion(req.body) })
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

  const { transaction, action } = req.body as TransactionProcessPayload

  try {
    if (!transaction.pspReference) return await procesarSinPsp(transaction.id, action.amount, plazo.signal, log, reply)
    const wompiTxn = await wompiClient().getTransaction(transaction.pspReference, plazo.signal)
    log.info({ estadoWompi: wompiTxn.status }, 'Estado consultado en Wompi')
    const result = WOMPI_STATUS_MAP[wompiTxn.status] ?? 'CHARGE_ACTION_REQUIRED'
    return reply.send({
      result,
      amount: action.amount,
      pspReference: transaction.pspReference,
      actions: accionesParaResultado(result),
      // B-2862: medio de pago (tarjeta/PSE/Nequi…) para la TransactionItem; ausente si Wompi no lo da.
      ...conDetalleMedioPago(wompiTxn),
    })
  } catch (error) {
    // B-1057: CHARGE_FAILURE es final en Saleor. Un timeout, un fallo de red o un
    // 5xx de Wompi dejan el estado DESCONOCIDO, que no es un rechazo: marcar la
    // transacción como fallida aunque Wompi termine aprobando la dejaría cobrada
    // y rota. Se responde ACTION_REQUIRED (como PENDING) y lo rescata el siguiente
    // transactionProcess, el webhook entrante de Wompi o la conciliación (B-412).
    log.error({ err: error }, 'No se pudo consultar Wompi; se responde CHARGE_ACTION_REQUIRED para no cerrar la transacción como fallida')
    return reply.send({
      result: 'CHARGE_ACTION_REQUIRED',
      amount: action.amount,
      // Sin psp (B-2618) un fallo inesperado, p. ej. al construir el cliente, no inventa un pspReference vacío.
      ...(transaction.pspReference ? { pspReference: transaction.pspReference } : {}),
      actions: accionesParaResultado('CHARGE_ACTION_REQUIRED'),
      message: 'Estado en Wompi desconocido por un fallo transitorio; se reintentará',
    })
  } finally {
    plazo.limpiar()
  }
}

/**
 * B-2618: Saleor llama a process sin `pspReference` solo tras un inicio ambiguo (initialize respondió
 * CHARGE_ACTION_REQUIRED sin psp: estado desconocido). Responder CHARGE_FAILURE sería final sin prueba (B-1061):
 * el comprador podría pagar otra vez con la huérfana aún PENDING en Wompi. Se busca por la misma `reference` que
 * usó initialize; una única coincidencia con importe y moneda correctos manda, y si no, ACTION_REQUIRED sin psp.
 */
async function procesarSinPsp(
  transactionId: string,
  amount: number,
  signal: AbortSignal,
  log: FastifyRequest['log'],
  reply: FastifyReply,
) {
  const reference = referenciaParaWompi(transactionId)
  log.warn({ reference }, 'Sin pspReference en el payload: se busca la transacción en Wompi por reference')
  const existente = await buscarPorReferencia(wompiClient(), { reference, centavos: copToCents(amount) }, signal, log)
  if (!existente) {
    return reply.send({
      result: 'CHARGE_ACTION_REQUIRED',
      amount,
      actions: accionesParaResultado('CHARGE_ACTION_REQUIRED'),
      message: MENSAJE_SIN_PSP_DESCONOCIDO,
    })
  }
  const result = WOMPI_STATUS_MAP[existente.status] ?? 'CHARGE_ACTION_REQUIRED'
  log.info({ pspReference: existente.id, estadoWompi: existente.status, result }, 'Transacción localizada en Wompi por reference')
  return reply.send({ result, amount, pspReference: existente.id, actions: accionesParaResultado(result), ...conDetalleMedioPago(existente) })
}
