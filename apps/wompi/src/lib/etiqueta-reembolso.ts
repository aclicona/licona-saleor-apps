/**
 * Etiqueta `references` del `POST /refunds` de Wompi (B-2856).
 *
 * Desde el 2026-12-01 el sandbox rechaza con 422 («V1 refund API is not supported in sandbox») el cuerpo sin
 * `references`; con la clave (array de ≤5 strings de ≤40 caracteres, opcional en producción) responde 201. Se
 * envía SIEMPRE un único elemento, determinista y trazable: el id de Saleor de la transacción (el payload de
 * `TRANSACTION_REFUND_REQUESTED` no trae el id de la solicitud de reembolso). Es solo una etiqueta: NO es una
 * clave de idempotencia, no lleva datos personales y nunca lanza.
 */
export const MAX_LARGO_ETIQUETA = 40

const NO_PERMITIDOS = /[^A-Za-z0-9_-]/g

/** Saneado a `[A-Za-z0-9_-]` y recortado a los ÚLTIMOS 40: los ids globales de Saleor comparten el prefijo. */
function sanear(valor: string | undefined): string {
  return (valor ?? '').replace(NO_PERMITIDOS, '').slice(-MAX_LARGO_ETIQUETA)
}

/** Respaldo fijo y no personal si ni la etiqueta ni el id de la transacción de Wompi sobreviven al saneado. */
export const ETIQUETA_POR_DEFECTO = 'saleor-refund'

export function etiquetaReembolso(etiqueta: string | undefined, transactionIdWompi: string): string {
  return sanear(etiqueta) || sanear(transactionIdWompi) || ETIQUETA_POR_DEFECTO
}
