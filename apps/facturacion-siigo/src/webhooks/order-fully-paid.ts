import type { FastifyReply, FastifyRequest } from 'fastify'
import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigFacturacion } from '../config.js'
import { camposDeCorrelacion } from '../lib/correlacion.js'

/**
 * Webhook asíncrono ORDER_FULLY_PAID (B-440).
 *
 * Parte 1: verifica la firma de Saleor (JWS/RS256 contra el JWKS, como envios y
 * wompi; NO HMAC) y responde. NO emite ninguna factura: aún no existe cliente HTTP
 * de Siigo. Por eso responde 200 con «facturación apagada» SIEMPRE, también con
 * `FACTURACION_ACTIVA=true` — en ese caso lo deja escrito en el log para que nadie
 * crea que encender el interruptor ya factura.
 *
 * Firma inválida → 401 (Saleor reintenta; un 401 persistente es para investigar).
 *
 * Logs: solo orderId (correlación), estado y motivo. Nunca el cuerpo ni cabeceras.
 */
export function crearManejadorOrderFullyPaid(config: ConfigFacturacion) {
  return async function orderFullyPaidHandler(request: FastifyRequest, reply: FastifyReply) {
    // Logger con orderId ya puesto, ANTES de verificar la firma, para que también
    // quede constancia de lo que se rechaza.
    const log = request.log.child({ webhook: 'order-fully-paid', ...camposDeCorrelacion(request.body) })
    log.info('Webhook de Saleor recibido')

    const signature = request.headers['saleor-signature'] as string | undefined
    const rawBody = (request as FastifyRequest & { rawBody?: string }).rawBody ?? ''
    const saleorApiUrl = process.env.SALEOR_API_URL ?? ''

    try {
      await verifySaleorWebhook(rawBody, signature, saleorApiUrl)
    } catch (err) {
      if (err instanceof SaleorWebhookError) log.warn({ motivo: err.reason }, err.message)
      else log.warn({ error: String(err) }, 'Fallo inesperado verificando la firma de Saleor')
      return reply.status(401).send({ error: 'Invalid webhook signature' })
    }

    // TODO(B-440 parte 3): con la facturación activa, leer el pedido y su marca
    // `facturacion.siigo` (lib/idempotencia.ts → decidirEmision), mapearlo
    // (providers/siigo/mapear-factura.ts), emitir con el cliente de Siigo y
    // escribir la marca. Hasta entonces no se emite nada, esté como esté el interruptor.
    if (config.activa) {
      log.warn(
        { estado: 'apagada', interruptor: true },
        'Facturación apagada: FACTURACION_ACTIVA=true pero esta versión aún no emite (falta el cliente de Siigo, parte 3)',
      )
    } else {
      log.info({ estado: 'apagada', interruptor: false }, 'Facturación apagada: no se emite factura')
    }
    return reply.status(200).send({ facturacion: 'apagada' })
  }
}
