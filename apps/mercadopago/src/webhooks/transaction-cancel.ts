import type { ConfigPagos } from '../config.js'
import { respuestaFallo } from '../lib/respuestas.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'

/** TRANSACTION_CANCELATION_REQUESTED (B-430 parte 1): verifica la firma y responde `CANCEL_FAILURE` siempre. */
export function crearManejadorTransactionCancel(config: ConfigPagos): Manejador {
  return crearManejadorApagado('transaction-cancelation-requested', config, (cuerpo) => respuestaFallo('CANCEL_FAILURE', cuerpo))
}
