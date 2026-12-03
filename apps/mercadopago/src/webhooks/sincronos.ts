import type { ConfigPagos } from '../config.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import { MercadoPagoClient, type FetchFn } from '../mercadopago/cliente.js'
import type { Manejador } from './manejador-apagado.js'
import { crearManejadorPaymentGatewayInitialize } from './payment-gateway-initialize.js'
import { crearManejadorTransactionCancel } from './transaction-cancel.js'
import { crearManejadorTransactionCharge } from './transaction-charge.js'
import { crearManejadorTransactionInitialize, type DependenciasPago } from './transaction-initialize.js'
import { crearManejadorTransactionProcess } from './transaction-process.js'
import { crearManejadorTransactionRefund } from './transaction-refund.js'

export interface OpcionesManejadores {
  /** Doble de prueba del `fetch` del cliente de Mercado Pago. Por defecto, el global. */
  fetchFn?: FetchFn
  /** Reloj para la vigencia de la preferencia y la guardia. Por defecto, `new Date()`. */
  ahora?: () => Date
}

/**
 * Ruta → handler de cada webhook síncrono. `index.ts` registra exactamente este mapa, y
 * `contrato-plazo.test.ts` exige que sus rutas sean las síncronas del manifiesto (ni más ni menos).
 *
 * Único punto que construye el cliente de Mercado Pago (`sin-red.test.ts`), y solo con la App encendida
 * (`MERCADOPAGO_ACTIVA=true`): apagada, ningún handler tiene con qué llamar a Mercado Pago.
 */
export function manejadoresSincronos(config: ConfigPagos, opciones: OpcionesManejadores = {}): Record<string, Manejador> {
  const deps: DependenciasPago | undefined = config.activa
    ? {
        mercadopago: new MercadoPagoClient({ accessToken: config.mercadopago.accessToken, fetchFn: opciones.fetchFn }),
        ahora: opciones.ahora ?? (() => new Date()),
        appUrl: config.mercadopago.appUrl,
        storefrontUrl: config.mercadopago.storefrontUrl,
      }
    : undefined
  return {
    [RUTAS_WEBHOOKS.paymentGatewayInitialize]: crearManejadorPaymentGatewayInitialize(config),
    [RUTAS_WEBHOOKS.transactionInitialize]: crearManejadorTransactionInitialize(config, deps),
    [RUTAS_WEBHOOKS.transactionProcess]: crearManejadorTransactionProcess(config, deps),
    [RUTAS_WEBHOOKS.transactionCharge]: crearManejadorTransactionCharge(config),
    [RUTAS_WEBHOOKS.transactionRefund]: crearManejadorTransactionRefund(config),
    [RUTAS_WEBHOOKS.transactionCancel]: crearManejadorTransactionCancel(config),
  }
}
