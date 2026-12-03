import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify'
import { crearPlazo, type Plazo } from '@licona/webhook-utils'
import { camposDeCorrelacion } from '../lib/correlacion.js'
import { firmaValida } from '../lib/firma.js'

export type Manejador = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>

/** Lo que recibe la lógica de un webhook ya verificado. */
export interface ContextoFirmado {
  cuerpo: unknown
  log: FastifyBaseLogger
  plazo: Plazo
}

/**
 * Esqueleto común de los 6 webhooks síncronos (B-430; extraído de `manejador-apagado.ts` en la parte 3):
 *
 * 1. `crearPlazo()` en la primera línea (B-1080; lo vigila `contrato-plazo.test.ts`). La lógica pasa
 *    `plazo.signal` a toda llamada a Mercado Pago.
 * 2. Logger con las claves de correlación ANTES de verificar, para dejar constancia de lo rechazado.
 * 3. Firma JWS/RS256 de Saleor: inválida → 401.
 * 4. Firma válida → `procesar` decide la respuesta.
 *
 * Logs: solo correlación, estado y motivo. Nunca el cuerpo ni las cabeceras.
 */
export function crearManejadorFirmado(webhook: string, procesar: (ctx: ContextoFirmado) => Promise<unknown> | unknown): Manejador {
  return async function manejadorFirmado(req, reply) {
    const plazo = crearPlazo()
    try {
      const log = req.log.child({ webhook, ...camposDeCorrelacion(req.body) })
      log.info('Webhook de Saleor recibido')

      if (!(await firmaValida(req, log))) return reply.status(401).send({ error: 'Invalid signature' })

      return reply.send(await procesar({ cuerpo: req.body, log, plazo }))
    } finally {
      plazo.limpiar()
    }
  }
}
