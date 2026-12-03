/**
 * `pspReference` de un reembolso cuyo id en Mercado Pago no se conoce (B-430 parte 5, B-2822; gemelo de
 * `apps/wompi/src/lib/referencia-reembolso.ts`, B-1071/B-1077).
 *
 * Si la creación del reembolso no tiene respuesta (timeout, 5xx, cuerpo raro), el reembolso pudo crearse. Saleor
 * no admite un resultado síncrono «desconocido»: responder solo con `pspReference` deja el `REFUND_REQUEST` abierto
 * y la conciliación lo cierra. Esa referencia tiene que ser ÚNICA por petición (Saleor guarda un solo request por
 * psp) y llevar el id del pago, que es lo que la conciliación consulta (`GET /v1/payments/{id}/refunds`):
 *
 *     <idPago>:reembolso-sin-id:<clave de idempotencia>
 *
 * La clave es la misma `X-Idempotency-Key` que se envió: así el operador o soporte de Mercado Pago pueden
 * rastrear la petición.
 */

export const SEPARADOR_REEMBOLSO_SIN_ID = ':reembolso-sin-id:'

const ID_PAGO = /^\d{1,30}$/

export function referenciaReembolsoSinId(idPago: string, clave: string): string {
  if (!ID_PAGO.test(idPago)) throw new TypeError('id de pago inválido para la referencia del reembolso')
  return `${idPago}${SEPARADOR_REEMBOLSO_SIN_ID}${clave}`
}

/** Id del pago de una referencia sin id, o `undefined` si no lo es. Nunca lanza (el psp sale de Saleor). */
export function pagoDeReferenciaSinId(psp: unknown): string | undefined {
  if (typeof psp !== 'string') return undefined
  const i = psp.indexOf(SEPARADOR_REEMBOLSO_SIN_ID)
  if (i <= 0) return undefined
  const idPago = psp.slice(0, i)
  const clave = psp.slice(i + SEPARADOR_REEMBOLSO_SIN_ID.length)
  return ID_PAGO.test(idPago) && clave.length > 0 ? idPago : undefined
}
