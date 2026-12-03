import type { ConfigPagos } from '../config.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import { conciliarMercadoPago, nuevaMemoriaConciliacion, type LogConciliacion, type ResultadoConciliacion } from '../lib/conciliacion.js'
import { crearClienteSaleor, type ClienteSaleor, type FetchFn as FetchSaleor } from '../lib/saleor-client.js'
import { MercadoPagoClient, type FetchFn } from '../mercadopago/cliente.js'
import { crearManejadorNotificaciones } from './mercadopago-incoming.js'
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
  /** Doble de prueba del `fetch` del cliente de Saleor (notificaciones). Por defecto, el global. */
  fetchSaleor?: FetchSaleor
}

/**
 * Ruta → handler de cada webhook síncrono. `index.ts` registra exactamente este mapa, y
 * `contrato-plazo.test.ts` exige que sus rutas sean las síncronas del manifiesto (ni más ni menos).
 *
 * Único punto que construye el cliente de Mercado Pago (`sin-red.test.ts`), y solo con la App encendida
 * (`MERCADOPAGO_ACTIVA=true`): apagada, ningún handler tiene con qué llamar a Mercado Pago.
 */
export function manejadoresSincronos(config: ConfigPagos, opciones: OpcionesManejadores = {}): Record<string, Manejador> {
  const deps = dependenciasPago(config, opciones)
  return {
    [RUTAS_WEBHOOKS.paymentGatewayInitialize]: crearManejadorPaymentGatewayInitialize(config),
    [RUTAS_WEBHOOKS.transactionInitialize]: crearManejadorTransactionInitialize(config, deps),
    [RUTAS_WEBHOOKS.transactionProcess]: crearManejadorTransactionProcess(config, deps),
    [RUTAS_WEBHOOKS.transactionCharge]: crearManejadorTransactionCharge(config),
    [RUTAS_WEBHOOKS.transactionRefund]: crearManejadorTransactionRefund(config, deps),
    [RUTAS_WEBHOOKS.transactionCancel]: crearManejadorTransactionCancel(config, deps),
  }
}

/** Dependencias de los handlers encendidos; `undefined` con la App apagada (ningún handler tiene con qué hacer red). */
function dependenciasPago(config: ConfigPagos, opciones: OpcionesManejadores): DependenciasPago | undefined {
  return config.activa
    ? {
        mercadopago: new MercadoPagoClient({ accessToken: config.mercadopago.accessToken, fetchFn: opciones.fetchFn }),
        ahora: opciones.ahora ?? (() => new Date()),
        appUrl: config.mercadopago.appUrl,
        storefrontUrl: config.mercadopago.storefrontUrl,
      }
    : undefined
}

/**
 * Handler de `RUTA_NOTIFICACIONES` (parte 4, B-2821): las notificaciones de Mercado Pago. Mismo cliente y mismo
 * interruptor que los síncronos. El cliente de Saleor se arma en cada notificación desde el entorno, como
 * `appRegistrada` de wompi: sin `SALEOR_API_URL`/`SALEOR_APP_TOKEN` el handler responde 503 (arranque degradado).
 */
export function manejadorNotificaciones(config: ConfigPagos, opciones: OpcionesManejadores = {}): Manejador {
  const deps = dependenciasPago(config, opciones)
  if (!config.activa || !deps) return crearManejadorNotificaciones(config)
  return crearManejadorNotificaciones(config, {
    mercadopago: deps.mercadopago,
    webhookSecret: config.mercadopago.webhookSecret,
    saleor: () => saleorDesdeEntorno(opciones),
  })
}

/** Cliente de Saleor desde `SALEOR_API_URL`/`SALEOR_APP_TOKEN` (como `appRegistrada` de wompi); `null` sin ellos. */
function saleorDesdeEntorno(opciones: OpcionesManejadores): ClienteSaleor | null {
  const apiUrl = process.env.SALEOR_API_URL?.trim()
  const token = process.env.SALEOR_APP_TOKEN?.trim()
  return apiUrl && token ? crearClienteSaleor({ apiUrl, token, fetchFn: opciones.fetchSaleor }) : null
}

export interface ConciliacionMercadoPago {
  /** ¿Hay a quién reportar? (token de la App en el entorno). */
  registrada: () => boolean
  /** Una corrida (`lib/conciliacion.ts`); `null` si la App no está registrada en Saleor. Nunca lanza. */
  conciliar: (log: LogConciliacion) => Promise<ResultadoConciliacion | null>
}

/**
 * Conciliación periódica (parte 5, B-2822): mismo cliente e interruptor que los handlers. `undefined` con la App
 * apagada: entonces `index.ts` no arma ningún temporizador y nada habla con Mercado Pago.
 */
export function conciliacionMercadoPago(config: ConfigPagos, opciones: OpcionesManejadores = {}): ConciliacionMercadoPago | undefined {
  const deps = dependenciasPago(config, opciones)
  if (!config.activa || !deps) return undefined
  // Una memoria por proceso: turnos justos entre corridas y avisos de revisión humana sin repetir (M3).
  const memoria = nuevaMemoriaConciliacion()
  return {
    registrada: () => saleorDesdeEntorno(opciones) !== null,
    conciliar: async (log) => {
      const saleor = saleorDesdeEntorno(opciones)
      return saleor ? conciliarMercadoPago({ mercadopago: deps.mercadopago, saleor, ahora: deps.ahora, log, memoria }) : null
    },
  }
}
