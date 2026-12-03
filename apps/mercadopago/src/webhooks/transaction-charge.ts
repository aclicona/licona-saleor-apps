import type { ConfigPagos } from '../config.js'
import { MENSAJE_SIN_CAPTURA, importeDelEvento, respuestaFallo } from '../lib/respuestas.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'
import { crearManejadorFirmado } from './manejador-firmado.js'

/**
 * TRANSACTION_CHARGE_REQUESTED: `CHARGE_FAILURE` fijo, sin red. Apagada, con el mensaje de «no disponible» (parte 1);
 * encendida (parte 3, B-2820), porque Checkout Pro cobra en el momento del pago: no hay autorización separada que
 * capturar (ruling de Fable).
 */
export function crearManejadorTransactionCharge(config: ConfigPagos): Manejador {
  const webhook = 'transaction-charge-requested'
  if (!config.activa) return crearManejadorApagado(webhook, config, (cuerpo) => respuestaFallo('CHARGE_FAILURE', cuerpo))
  return crearManejadorFirmado(webhook, ({ cuerpo, log }) => {
    log.warn({}, 'Saleor pidió capturar un cobro: Mercado Pago (Checkout Pro) no tiene autorización separada')
    const amount = importeDelEvento(cuerpo)
    return { result: 'CHARGE_FAILURE', ...(amount === undefined ? {} : { amount }), message: MENSAJE_SIN_CAPTURA }
  })
}
