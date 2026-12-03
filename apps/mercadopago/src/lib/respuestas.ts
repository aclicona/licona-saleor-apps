/**
 * Respuestas fijas de la App de Mercado Pago en la parte 1 (B-430).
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
