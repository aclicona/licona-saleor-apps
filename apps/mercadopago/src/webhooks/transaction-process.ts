import type { ConfigPagos } from '../config.js'
import { respuestaFallo } from '../lib/respuestas.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'

/** TRANSACTION_PROCESS_SESSION (B-430 parte 1): verifica la firma y responde `CHARGE_FAILURE` siempre. */
export function crearManejadorTransactionProcess(config: ConfigPagos): Manejador {
  return crearManejadorApagado('transaction-process-session', config, (cuerpo) => respuestaFallo('CHARGE_FAILURE', cuerpo))
}
