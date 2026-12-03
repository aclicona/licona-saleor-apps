import type { ConfigPagos } from '../config.js'
import { respuestaGatewayNoDisponible } from '../lib/respuestas.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'

/** PAYMENT_GATEWAY_INITIALIZE_SESSION (B-430 parte 1): verifica la firma y responde `data: { disponible: false }` siempre. */
export function crearManejadorPaymentGatewayInitialize(config: ConfigPagos): Manejador {
  return crearManejadorApagado('payment-gateway-initialize-session', config, () => respuestaGatewayNoDisponible())
}
