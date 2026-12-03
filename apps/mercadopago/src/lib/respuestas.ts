/**
 * Respuestas fijas de la App de Mercado Pago (B-430; las de «no disponible» desde la parte 1).
 *
 * Mensajes FIJOS, nunca construidos con datos del payload o de errores: lo que se responde a Saleor
 * puede acabar visible en el Dashboard o en el storefront.
 *
 * Forma (la de `apps/wompi/contrato-respuestas/*__fallo_*.json`): `{ result, amount, message }`, con
 * `amount` tomado del `action.amount` del evento. Sin `pspReference`: no se creó nada en Mercado Pago.
 */

export const MENSAJE_NO_DISPONIBLE = 'Mercado Pago no está disponible'

export type ResultadoFallo = 'CHARGE_FAILURE' | 'REFUND_FAILURE' | 'CANCEL_FAILURE'

export interface RespuestaFallo {
  result: ResultadoFallo
  amount?: number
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
  return { result, ...(amount === undefined ? {} : { amount }), message: MENSAJE_NO_DISPONIBLE }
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
