import type { FastifyReply, FastifyRequest } from 'fastify'
import { crearPlazo } from '@licona/webhook-utils'
import type { ConfigPagos } from '../config.js'
import { camposDeCorrelacion } from '../lib/correlacion.js'
import { firmaValida } from '../lib/firma.js'

export type Manejador = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>

/**
 * Esqueleto común de los 6 webhooks síncronos en la parte 1 de B-430.
 *
 * 1. `crearPlazo()` en la primera línea (B-1080; lo vigila `contrato-plazo.test.ts`).
 * 2. Logger con las claves de correlación ANTES de verificar, para dejar constancia de lo rechazado.
 * 3. Firma JWS/RS256 de Saleor: inválida → 401.
 * 4. Firma válida → la respuesta FIJA de «no disponible», SIEMPRE: también con `MERCADOPAGO_ACTIVA=true`,
 *    porque aún no existe cliente de Mercado Pago. Con el interruptor encendido se avisa en el log para
 *    que nadie crea que encenderlo ya cobra.
 *
 * Logs: solo correlación, estado y motivo. Nunca el cuerpo ni las cabeceras.
 */
export function crearManejadorApagado(
  webhook: string,
  config: ConfigPagos,
  responder: (cuerpo: unknown) => unknown,
): Manejador {
  return async function manejadorApagado(req, reply) {
    const plazo = crearPlazo()
    try {
      const log = req.log.child({ webhook, ...camposDeCorrelacion(req.body) })
      log.info('Webhook de Saleor recibido')

      if (!(await firmaValida(req, log))) return reply.status(401).send({ error: 'Invalid signature' })

      // TODO B-430 parte 3: con la App activa, llamar a Mercado Pago (Checkout Pro) pasando plazo.signal.
      if (config.activa) {
        log.warn(
          { estado: 'apagada', interruptor: true },
          'Mercado Pago apagado: MERCADOPAGO_ACTIVA=true pero esta versión aún no cobra (falta el cliente, parte 3)',
        )
      } else {
        log.info({ estado: 'apagada', interruptor: false }, 'Mercado Pago apagado: se responde no disponible')
      }
      return reply.send(responder(req.body))
    } finally {
      plazo.limpiar()
    }
  }
}
