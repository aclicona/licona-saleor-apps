import type { FastifyReply, FastifyRequest } from 'fastify'
import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigFacturacion, ConfigSiigo } from '../config.js'
import { camposDeCorrelacion } from '../lib/correlacion.js'
import { crearOrquestadorEmision, type OrquestadorEmision } from '../lib/orquestar-emision.js'
import { clienteSaleorDesdeEntorno, type ClienteSaleor } from '../lib/saleor-client.js'
import { crearClienteSiigo, type ClienteSiigo } from '../providers/siigo/cliente.js'

export interface ClientesEmision {
  saleor: ClienteSaleor
  siigo: ClienteSiigo
}

export interface OpcionesManejador {
  /** Construye los clientes reales. Los tests inyectan dobles. */
  construirClientes?: (siigo: ConfigSiigo) => ClientesEmision
  /** Reloj del orquestador (tests). */
  ahora?: () => Date
}

function clientesDesdeEntorno(siigo: ConfigSiigo): ClientesEmision {
  return { saleor: clienteSaleorDesdeEntorno(), siigo: crearClienteSiigo(siigo) }
}

/**
 * Webhook asíncrono ORDER_FULLY_PAID (B-440).
 *
 * Verifica la firma de Saleor (JWS/RS256 contra el JWKS, como envios y wompi; NO
 * HMAC). Firma inválida → 401. Saleor NO reintenta 3xx/4xx: un 401 deja esa entrega
 * perdida (queda en el log como aviso, para investigar); solo los 5xx y los timeouts se reintentan.
 *
 * Apagada (`FACTURACION_ACTIVA` distinto del literal `true`): 200 «apagada» sin
 * tocar Saleor ni Siigo. Activa (parte 3, B-2815): emite con
 * `lib/orquestar-emision.ts`, que decide el status (200, o 503 solo cuando es
 * seguro que Saleor reintente). Los clientes se construyen la primera vez que
 * hacen falta (perezoso): el arranque apagado no los necesita, y uno fallido se
 * vuelve a intentar en el siguiente webhook. ⚠️ Asume UNA sola réplica (candado
 * en memoria; ver el orquestador).
 *
 * Logs: solo orderId (correlación), estado, motivos, ids de Siigo y códigos.
 * Nunca el cuerpo, cabeceras ni datos del comprador.
 */
export function crearManejadorOrderFullyPaid(config: ConfigFacturacion, opciones: OpcionesManejador = {}) {
  const construirClientes = opciones.construirClientes ?? clientesDesdeEntorno
  let orquestador: OrquestadorEmision | null = null

  return async function orderFullyPaidHandler(request: FastifyRequest, reply: FastifyReply) {
    // Logger con orderId ya puesto, ANTES de verificar la firma, para que también
    // quede constancia de lo que se rechaza.
    const correlacion = camposDeCorrelacion(request.body)
    const log = request.log.child({ webhook: 'order-fully-paid', ...correlacion })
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

    if (!config.activa) {
      log.info({ estado: 'apagada', interruptor: false }, 'Facturación apagada: no se emite factura')
      return reply.status(200).send({ facturacion: 'apagada' })
    }

    if (!correlacion.orderId) {
      // Firmado pero sin order.id: reintentar no lo arregla.
      log.error({ estado: 'omitida', motivo: 'sin_order_id' }, 'Webhook sin order.id: no se emite factura')
      return reply.status(200).send({ facturacion: 'omitida', motivo: 'sin_order_id' })
    }

    if (!orquestador) {
      try {
        const clientes = construirClientes(config.siigo)
        orquestador = crearOrquestadorEmision({ ...clientes, config: config.siigo, ahora: opciones.ahora })
      } catch (err) {
        log.error(
          { estado: 'fallo_configuracion', clase: err instanceof Error ? err.name : typeof err },
          'No se pudieron construir los clientes de Saleor/Siigo: se pide reintento',
        )
        return reply.status(503).send({ facturacion: 'fallo_configuracion' })
      }
    }

    const resultado = await orquestador.emitir(correlacion.orderId, log)
    return reply.status(resultado.status).send(resultado.cuerpo)
  }
}
