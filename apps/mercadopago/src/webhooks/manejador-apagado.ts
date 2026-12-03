import type { ConfigPagos } from '../config.js'
import { crearManejadorFirmado, type Manejador } from './manejador-firmado.js'

export type { Manejador } from './manejador-firmado.js'

/**
 * Handler «no disponible» (B-430 parte 1): firma verificada y respuesta FIJA, sin red.
 *
 * Desde la parte 3 lo usan: los 6 webhooks con la App apagada (`MERCADOPAGO_ACTIVA` distinto de `true`), y con la
 * App encendida los que aún no están implementados (gateway: parte 6; reembolso y anulación lo están desde la parte 5). En ese
 * segundo caso se avisa en el log para que nadie crea que encenderla ya los atiende.
 */
export function crearManejadorApagado(
  webhook: string,
  config: ConfigPagos,
  responder: (cuerpo: unknown) => unknown,
): Manejador {
  return crearManejadorFirmado(webhook, ({ cuerpo, log }) => {
    if (config.activa) {
      log.warn(
        { estado: 'apagada', interruptor: true },
        'Mercado Pago apagado para este webhook: MERCADOPAGO_ACTIVA=true pero esta versión aún no lo atiende',
      )
    } else {
      log.info({ estado: 'apagada', interruptor: false }, 'Mercado Pago apagado: se responde no disponible')
    }
    return responder(cuerpo)
  })
}
