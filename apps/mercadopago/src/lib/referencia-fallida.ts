import { randomUUID } from 'node:crypto'

/**
 * `pspReference` sintético de un `REFUND_FAILURE` / `CANCEL_FAILURE` síncrono que NO creó nada en Mercado Pago (B-2877,
 * gemelo de `referenciaReembolsoFallido` de wompi, B-2863).
 *
 * Saleor (`payment/utils.py::deduplicate_event`) deduplica los eventos de una transacción por `pspReference` + `type`:
 * con el psp nulo, un segundo fallo con otro importe chocaba con el anterior («already exists with different amount»)
 * y el operador veía ese error en vez del motivo. La referencia es única por solicitud:
 *
 *     <psp de la transacción>:reembolso-fallido:<uuid>   (o :anulacion-fallida:, o sin-psp:… si falta el psp)
 *
 * No es un id de Mercado Pago: la conciliación nunca la consulta (no es numérica ni una referencia sin id: «psp con
 * forma desconocida» → revisión humana si apareciera abierta) y no casa con ningún reembolso.
 *
 * `CHARGE_FAILURE` NO la lleva: la guardia de segundo cobro (`guardia-segundo-cobro.ts::tieneResultadoFinal`) toma
 * un `CHARGE_FAILURE` con psp como fallo probado y dejaría de consultar Mercado Pago por esa transacción.
 */
export const SEPARADOR_REEMBOLSO_FALLIDO = ':reembolso-fallido:'
export const SEPARADOR_ANULACION_FALLIDA = ':anulacion-fallida:'
const PREFIJO_SIN_PSP = 'sin-psp'

export type ResultadoConReferencia = 'REFUND_FAILURE' | 'CANCEL_FAILURE'

const SEPARADOR: Record<ResultadoConReferencia, string> = {
  REFUND_FAILURE: SEPARADOR_REEMBOLSO_FALLIDO,
  CANCEL_FAILURE: SEPARADOR_ANULACION_FALLIDA,
}

function pspDeLaTransaccion(cuerpo: unknown): string {
  if (typeof cuerpo !== 'object' || cuerpo === null) return ''
  const transaction = (cuerpo as Record<string, unknown>).transaction
  if (typeof transaction !== 'object' || transaction === null) return ''
  const psp = (transaction as Record<string, unknown>).pspReference
  return typeof psp === 'string' ? psp : ''
}

export function referenciaFallida(result: ResultadoConReferencia, cuerpo: unknown): string {
  return `${pspDeLaTransaccion(cuerpo) || PREFIJO_SIN_PSP}${SEPARADOR[result]}${randomUUID()}`
}

/** ¿Es una referencia sintética de fallo y no un id de Mercado Pago? Nunca lanza (el psp sale de Saleor). */
export function esReferenciaFallida(psp: unknown): boolean {
  return typeof psp === 'string' && Object.values(SEPARADOR).some((sep) => psp.includes(sep))
}
