/**
 * `idempotencyKey` de los eventos de acción de Saleor ≥ 3.23 (B-430 parte 5, B-2822, hallazgo H1 de la revisión).
 *
 * Saleor reintenta la entrega de un webhook síncrono ante un 5xx (hasta 5 veces,
 * `saleor/webhook/transport/synchronous/transport.py` del fork) y cada reintento trae la MISMA clave; pedir la acción
 * otra vez es una petición nueva con otra clave (`schema.graphql` del fork, `TransactionRefundRequested.idempotencyKey`;
 * el fork la genera con `uuid4`). Con ella como `X-Idempotency-Key`, un reintento de Saleor no reembolsa dos veces.
 *
 * Sin clave o con una que no cumple el alfabeto, NO se fabrica otra: quien llama falla cerrado (`*_FAILURE`), porque
 * una clave inventada por petición es justo lo que permitía el doble reembolso.
 */

/** Alfabeto que no altera la cabecera ni la referencia sin id; 128 de tope (un UUID mide 36). */
const CLAVE = /^[A-Za-z0-9_-]{8,128}$/

export function claveDeSaleor(cuerpo: unknown): string | undefined {
  const clave = typeof cuerpo === 'object' && cuerpo !== null ? (cuerpo as Record<string, unknown>).idempotencyKey : undefined
  return typeof clave === 'string' && CLAVE.test(clave) ? clave : undefined
}
