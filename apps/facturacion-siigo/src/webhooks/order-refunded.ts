import type { FastifyReply, FastifyRequest } from 'fastify'
import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import { camposDeCorrelacion } from '../lib/correlacion.js'
import { crearAvisadorNotaCredito, type AvisadorNotaCredito } from '../lib/nota-credito.js'
import { clienteSaleorDesdeEntorno, type ClienteSaleorNotaCredito } from '../lib/saleor-client.js'

export interface OpcionesManejadorDevolucion {
  /** Construye el cliente real. Los tests inyectan un doble. */
  construirCliente?: () => ClienteSaleorNotaCredito
  ahora?: () => Date
}

/**
 * Webhook asíncrono ORDER_REFUNDED (B-3205): avisa de la nota crédito pendiente.
 *
 * Saleor lo dispara cada vez que sube el importe devuelto de una transacción del
 * pedido: REFUND_SUCCESS de Wompi/Mercado Pago o devolución manual con
 * `transactionCreate`/`transactionUpdate` + `amountRefunded`. La lógica está en
 * `lib/nota-credito.ts`; aquí solo la firma (JWS, como `order-fully-paid.ts`) y el
 * mapeo a status. Funciona también con `FACTURACION_ACTIVA` apagada: solo necesita
 * Saleor, y un pedido con marca `emitida` sigue teniendo su nota crédito pendiente.
 * Logs: orderId, número de pedido, factura de Siigo, importes; nunca datos del comprador.
 */
export function crearManejadorOrderRefunded(opciones: OpcionesManejadorDevolucion = {}) {
  const construirCliente = opciones.construirCliente ?? (() => clienteSaleorDesdeEntorno())
  let avisador: AvisadorNotaCredito | null = null

  return async function orderRefundedHandler(request: FastifyRequest, reply: FastifyReply) {
    const correlacion = camposDeCorrelacion(request.body)
    const log = request.log.child({ webhook: 'order-refunded', ...correlacion })
    log.info('Webhook de Saleor recibido')

    const signature = request.headers['saleor-signature'] as string | undefined
    const rawBody = (request as FastifyRequest & { rawBody?: string }).rawBody ?? ''
    try {
      await verifySaleorWebhook(rawBody, signature, process.env.SALEOR_API_URL ?? '')
    } catch (err) {
      if (err instanceof SaleorWebhookError) log.warn({ motivo: err.reason }, err.message)
      else log.warn({ error: String(err) }, 'Fallo inesperado verificando la firma de Saleor')
      return reply.status(401).send({ error: 'Invalid webhook signature' })
    }

    if (!correlacion.orderId) {
      log.error({ estado: 'omitida', motivo: 'sin_order_id' }, 'Webhook sin order.id: no se avisa de nota crédito')
      return reply.status(200).send({ notaCredito: 'omitida', motivo: 'sin_order_id' })
    }

    if (!avisador) {
      try {
        avisador = crearAvisadorNotaCredito({ saleor: construirCliente(), ahora: opciones.ahora })
      } catch (err) {
        log.error({ estado: 'fallo_configuracion', clase: err instanceof Error ? err.name : typeof err }, 'No se pudo construir el cliente de Saleor: se pide reintento')
        return reply.status(503).send({ notaCredito: 'fallo_configuracion' })
      }
    }

    const resultado = await avisador.avisar(correlacion.orderId, log)
    return reply.status(resultado.status).send(resultado.cuerpo)
  }
}
