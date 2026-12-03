import type { ConfigPagos } from '../config.js'
import { comprobarSegundoCobro } from '../lib/guardia-segundo-cobro.js'
import { ImporteInvalido, MONEDA_COP, pesosCopDesdeSaleor } from '../lib/money.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import {
  MENSAJE_IMPORTE_INVALIDO,
  MENSAJE_MONEDA,
  MENSAJE_RECHAZO_INICIO,
  MENSAJE_SIN_INICIO,
  MENSAJE_SIN_SALDO,
  accionesParaResultado,
  importeDelEvento,
  respuestaFallo,
} from '../lib/respuestas.js'
import { esRechazoDefinitivo } from '../mercadopago/error.js'
import type { ClienteMercadoPago } from '../mercadopago/tipos.js'
import { crearManejadorApagado, type Manejador } from './manejador-apagado.js'
import { crearManejadorFirmado, type ContextoFirmado } from './manejador-firmado.js'

/** Vigencia de la preferencia de Checkout Pro (ruling de Fable: ~30 min). */
export const EXPIRACION_PREFERENCIA_MS = 30 * 60_000
/** Ruta de las notificaciones de Mercado Pago (la registra la parte 4, B-2821). */
export const RUTA_NOTIFICACIONES = '/api/webhooks/mercadopago-incoming'
const TITULO = 'Pago en Licona'

export interface DependenciasPago {
  mercadopago: ClienteMercadoPago
  ahora: () => Date
  /** `APP_URL` y `STOREFRONT_URL` validadas https por `config.ts`, sin barra final. */
  appUrl: string
  storefrontUrl: string
}

function prop(o: unknown, clave: string): unknown {
  return typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[clave] : undefined
}

const fallo = (amount: unknown, message: string) => ({
  result: 'CHARGE_FAILURE',
  ...(amount === undefined ? {} : { amount }),
  message,
})

/**
 * TRANSACTION_INITIALIZE_SESSION con la App encendida (B-430 parte 3, B-2820): crea la preferencia de Checkout Pro y
 * manda al comprador a su `init_point`.
 *
 * - `external_reference` = `referenciaParaMercadoPago(transaction.id)`; `pspReference` inicial = id de la preferencia.
 * - `X-Idempotency-Key` = `preferencia-<referencia>`: determinista por transacción. Que MP la respete al crear
 *   preferencias está SIN VERIFICAR (docs); una preferencia duplicada comparte la referencia, así que sus pagos
 *   aparecen igual en la búsqueda de `transaction-process`.
 * - Guardia de segundo cobro antes de crear nada.
 * - Cualquier fallo al crear (4xx, 5xx, red, plazo, respuesta inválida) es `CHARGE_FAILURE`: a diferencia de wompi,
 *   crear una preferencia no mueve dinero, y si la respuesta no llegó nadie tiene su `init_point`: una preferencia
 *   huérfana no la puede pagar nadie. El comprador reintenta con una transacción nueva.
 */
export async function iniciarPago({ cuerpo, log, plazo }: ContextoFirmado, deps: DependenciasPago) {
  const transactionId = prop(prop(cuerpo, 'transaction'), 'id')
  const action = prop(cuerpo, 'action')
  // Solo un número finito vuelve a Saleor como `amount`; lo demás se omite (no se inventa un importe).
  const amount = importeDelEvento(cuerpo)
  const moneda = prop(action, 'currency')

  if (moneda !== MONEDA_COP) {
    log.error({ moneda: typeof moneda === 'string' ? moneda : undefined }, 'Mercado Pago solo cobra en COP: revisar la moneda del canal')
    return fallo(amount, MENSAJE_MONEDA)
  }
  if (amount !== undefined && amount <= 0) {
    log.warn({ amount }, 'Importe sin saldo por cobrar: se rechaza sin llamar a Mercado Pago')
    return fallo(amount, MENSAJE_SIN_SALDO)
  }
  let pesos: number
  try {
    pesos = pesosCopDesdeSaleor(prop(action, 'amount'), moneda)
  } catch (err) {
    if (!(err instanceof ImporteInvalido)) throw err
    log.error({ amount, motivo: err.message }, 'Importe inválido: se rechaza sin llamar a Mercado Pago')
    return fallo(amount, MENSAJE_IMPORTE_INVALIDO)
  }

  let referencia: string
  try {
    referencia = referenciaParaMercadoPago(String(transactionId))
  } catch {
    log.error({}, 'ID de transacción sin la forma esperada: no se puede derivar la external_reference')
    return fallo(amount, MENSAJE_SIN_INICIO)
  }
  const id = String(transactionId)

  const guardia = await comprobarSegundoCobro({
    sourceObject: prop(cuerpo, 'sourceObject'),
    appId: prop(prop(cuerpo, 'recipient'), 'id'),
    transactionId: id,
    mercadopago: deps.mercadopago,
    signal: plazo.signal,
    restanteMs: () => plazo.restanteMs(),
    log,
    ahora: deps.ahora,
  })
  // Sin pspReference ni data: en Mercado Pago no se creó nada para esta transacción.
  if (guardia.bloquear) return fallo(amount, guardia.message)

  const retorno = `${deps.storefrontUrl}/checkout/orden/${id}`
  try {
    const preferencia = await deps.mercadopago.crearPreferencia(
      {
        referenciaExterna: referencia,
        titulo: TITULO,
        importe: pesos,
        moneda,
        urlNotificacion: `${deps.appUrl}${RUTA_NOTIFICACIONES}`,
        urlsRetorno: { success: retorno, failure: retorno, pending: retorno },
        expiraEn: new Date(deps.ahora().getTime() + EXPIRACION_PREFERENCIA_MS),
        claveIdempotencia: `preferencia-${referencia}`,
      },
      plazo.signal,
    )
    // Aquí se ata el hilo de Saleor al de Mercado Pago. El init_point no se loguea: es el enlace de pago del comprador.
    log.info({ pspReference: preferencia.id, referencia, restanteMs: plazo.restanteMs() }, 'Preferencia creada en Mercado Pago')
    return {
      result: 'CHARGE_ACTION_REQUIRED',
      amount,
      pspReference: preferencia.id,
      actions: accionesParaResultado('CHARGE_ACTION_REQUIRED'),
      data: { url: preferencia.init_point },
    }
  } catch (err) {
    if (esRechazoDefinitivo(err)) {
      log.error({ err, status: err.status, referencia }, 'Mercado Pago rechazó crear la preferencia')
      return fallo(amount, MENSAJE_RECHAZO_INICIO)
    }
    // TypeError del cliente (URL sin https), red, plazo, 5xx o respuesta inválida (incl. init_point ajeno a MP).
    log.error({ err, referencia, abortado: plazo.signal.aborted }, 'No se pudo crear la preferencia en Mercado Pago')
    return fallo(amount, MENSAJE_SIN_INICIO)
  }
}

/** TRANSACTION_INITIALIZE_SESSION: apagada responde `CHARGE_FAILURE` fijo (parte 1); encendida crea la preferencia. */
export function crearManejadorTransactionInitialize(config: ConfigPagos, deps?: DependenciasPago): Manejador {
  const webhook = 'transaction-initialize-session'
  if (!config.activa || !deps) return crearManejadorApagado(webhook, config, (cuerpo) => respuestaFallo('CHARGE_FAILURE', cuerpo))
  return crearManejadorFirmado(webhook, (ctx) => iniciarPago(ctx, deps))
}
