import type { ConfigPagos } from '../config.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import type { Manejador } from './manejador-apagado.js'
import { crearManejadorPaymentGatewayInitialize } from './payment-gateway-initialize.js'
import { crearManejadorTransactionCancel } from './transaction-cancel.js'
import { crearManejadorTransactionCharge } from './transaction-charge.js'
import { crearManejadorTransactionInitialize } from './transaction-initialize.js'
import { crearManejadorTransactionProcess } from './transaction-process.js'
import { crearManejadorTransactionRefund } from './transaction-refund.js'

/**
 * Ruta → handler de cada webhook síncrono. `index.ts` registra exactamente este mapa, y
 * `contrato-plazo.test.ts` exige que sus rutas sean las síncronas del manifiesto (ni más ni menos).
 */
export function manejadoresSincronos(config: ConfigPagos): Record<string, Manejador> {
  return {
    [RUTAS_WEBHOOKS.paymentGatewayInitialize]: crearManejadorPaymentGatewayInitialize(config),
    [RUTAS_WEBHOOKS.transactionInitialize]: crearManejadorTransactionInitialize(config),
    [RUTAS_WEBHOOKS.transactionProcess]: crearManejadorTransactionProcess(config),
    [RUTAS_WEBHOOKS.transactionCharge]: crearManejadorTransactionCharge(config),
    [RUTAS_WEBHOOKS.transactionRefund]: crearManejadorTransactionRefund(config),
    [RUTAS_WEBHOOKS.transactionCancel]: crearManejadorTransactionCancel(config),
  }
}
