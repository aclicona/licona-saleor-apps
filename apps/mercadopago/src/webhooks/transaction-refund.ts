import type { ConfigPagos } from '../config.js'
import { respuestaFallo } from '../lib/respuestas.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'

/** TRANSACTION_REFUND_REQUESTED (B-430 parte 1): verifica la firma y responde `REFUND_FAILURE` siempre. */
export function crearManejadorTransactionRefund(config: ConfigPagos): Manejador {
  return crearManejadorApagado('transaction-refund-requested', config, (cuerpo) => respuestaFallo('REFUND_FAILURE', cuerpo))
}
