/**
 * Respuestas fijas de la App de Mercado Pago (B-430; las de «no disponible» desde la parte 1).
 *
 * Mensajes FIJOS, nunca construidos con datos del payload o de errores: lo que se responde a Saleor
 * puede acabar visible en el Dashboard o en el storefront.
 *
 * Forma (la de `apps/wompi/contrato-respuestas/*__fallo_*.json`): `{ result, amount, message }`, con
 * `amount` tomado del `action.amount` del evento. No se creó nada en Mercado Pago: `REFUND_FAILURE` y `CANCEL_FAILURE`
 * llevan una referencia sintética única (`referencia-fallida.ts`, B-2877); `CHARGE_FAILURE`, ninguna.
 */

import { referenciaFallida } from './referencia-fallida.js'

export const MENSAJE_NO_DISPONIBLE = 'Mercado Pago no está disponible'

export type ResultadoFallo = 'CHARGE_FAILURE' | 'REFUND_FAILURE' | 'CANCEL_FAILURE'

export interface RespuestaFallo {
  result: ResultadoFallo
  amount?: number
  pspReference?: string
  message: string
}

/** `action.amount` del evento si es un número finito; si no, se omite (no se inventa un importe). */
export function importeDelEvento(cuerpo: unknown): number | undefined {
  if (typeof cuerpo !== 'object' || cuerpo === null) return undefined
  const action = (cuerpo as Record<string, unknown>).action
  if (typeof action !== 'object' || action === null) return undefined
  const amount = (action as Record<string, unknown>).amount
  return typeof amount === 'number' && Number.isFinite(amount) ? amount : undefined
}

export function respuestaFallo(result: ResultadoFallo, cuerpo: unknown): RespuestaFallo {
  const amount = importeDelEvento(cuerpo)
  const pspReference = result === 'CHARGE_FAILURE' ? undefined : referenciaFallida(result, cuerpo)
  return {
    result,
    ...(amount === undefined ? {} : { amount }),
    ...(pspReference === undefined ? {} : { pspReference }),
    message: MENSAJE_NO_DISPONIBLE,
  }
}

/** PAYMENT_GATEWAY_INITIALIZE_SESSION: la pasarela no se ofrece (sin llave pública ni métodos). */
export function respuestaGatewayNoDisponible() {
  return { data: { disponible: false } }
}

// ── Parte 3 (B-2820): mensajes fijos de inicio, proceso y cobro con el interruptor encendido ──────────────────

export const MENSAJE_MONEDA = 'Mercado Pago solo cobra en pesos colombianos (COP)'
export const MENSAJE_SIN_SALDO = 'El carrito no tiene saldo por cobrar'
export const MENSAJE_IMPORTE_INVALIDO = 'Importe inválido para Mercado Pago: COP en pesos enteros'
export const MENSAJE_SIN_INICIO = 'No se pudo iniciar el pago con Mercado Pago'
export const MENSAJE_RECHAZO_INICIO = 'Mercado Pago rechazó iniciar el pago'
export const MENSAJE_PAGO_RECHAZADO = 'El pago fue rechazado; puede reintentar con otro medio'
export const MENSAJE_PAGO_PENDIENTE = 'El pago está pendiente de confirmación en Mercado Pago'
export const MENSAJE_SIN_PAGO = 'Aún no hay un pago aprobado en Mercado Pago'
export const MENSAJE_PAGO_DESCONOCIDO = 'Estado del pago en Mercado Pago desconocido; se reintentará'
export const MENSAJE_SIN_CAPTURA = 'Mercado Pago cobra al pagar: no hay autorización que capturar'

/**
 * Acciones que Saleor habilita sobre la transacción (como `accionesParaResultado` de wompi): solo un cobro hecho
 * admite reembolso; esta App nunca autoriza sin capturar.
 */
export function accionesParaResultado(result: string): Array<'REFUND'> {
  return result === 'CHARGE_SUCCESS' ? ['REFUND'] : []
}

// ── Parte 5 (B-2822): mensajes fijos de reembolso y anulación con el interruptor encendido ─────────────────────

export const MENSAJE_REEMBOLSO_SIN_PAGO = 'No hay un pago aprobado de Mercado Pago que reembolsar'
export const MENSAJE_REEMBOLSO_SIN_IDENTIFICAR = 'No se pudo identificar el pago en Mercado Pago; no se movió dinero, reintente'
export const MENSAJE_REEMBOLSO_VARIOS_PAGOS = 'Hay más de un pago aprobado en Mercado Pago para esta transacción: revise y reembolse desde el panel de Mercado Pago'
export const MENSAJE_PAGO_NO_REEMBOLSABLE = 'El pago no está aprobado en Mercado Pago: no se puede reembolsar'
export const MENSAJE_PAGO_AJENO = 'El pago de Mercado Pago no corresponde a esta transacción: no se reembolsa'
export const MENSAJE_REEMBOLSO_EXCEDE = 'El importe supera lo que queda por reembolsar en Mercado Pago'
export const MENSAJE_REEMBOLSO_RECHAZADO = 'Mercado Pago rechazó el reembolso; no se movió dinero'
export const MENSAJE_REEMBOLSO_NO_APROBADO = 'Mercado Pago no aprobó el reembolso'
export const MENSAJE_REEMBOLSO_SIN_TIEMPO = 'No hubo tiempo de pedir el reembolso a Mercado Pago; no se movió dinero, reintente'
export const MENSAJE_PAGO_SIN_VERIFICAR = 'No se pudo verificar el pago en Mercado Pago; no se movió dinero, reintente'
export const MENSAJE_SIN_CLAVE_IDEMPOTENCIA = 'Saleor no envió una clave de idempotencia válida: no se pidió nada a Mercado Pago'
export const MENSAJE_ANULACION_COBRADO = 'El pago ya está aprobado en Mercado Pago: use un reembolso'
export const MENSAJE_ANULACION_SIN_PENDIENTE = 'No hay un pago pendiente en Mercado Pago que anular'
export const MENSAJE_ANULACION_FALLIDA = 'No se pudo anular el pago en Mercado Pago; verifique su estado y reintente'
