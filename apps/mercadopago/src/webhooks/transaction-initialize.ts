import type { ConfigPagos } from '../config.js'
import { respuestaFallo } from '../lib/respuestas.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'

/** TRANSACTION_INITIALIZE_SESSION (B-430 parte 1): verifica la firma y responde `CHARGE_FAILURE` siempre. */
export function crearManejadorTransactionInitialize(config: ConfigPagos): Manejador {
  return crearManejadorApagado('transaction-initialize-session', config, (cuerpo) => respuestaFallo('CHARGE_FAILURE', cuerpo))
}
