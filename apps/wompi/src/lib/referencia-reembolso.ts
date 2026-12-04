import { randomUUID } from 'node:crypto'

/**
 * Referencia provisional de un reembolso cuyo id de Wompi no se llegó a conocer (B-1071).
 *
 * `transaction-refund` responde sin `result` y con `pspReference` = `<psp de la transacción>:reembolso-sin-id:<uuid>`
 * cuando no sabe el id del reembolso. La conciliación (B-1077) reconoce ese formato para no consultar a Wompi
 * con un id inexistente.
 */
export const SEPARADOR_REEMBOLSO_SIN_ID = ':reembolso-sin-id:'

export function esReferenciaSinId(psp: string): boolean {
  return psp.includes(SEPARADOR_REEMBOLSO_SIN_ID)
}

/** Psp de la transacción de Wompi: el prefijo antes del separador (`undefined` si no es una referencia sin id). */
export function transaccionDeReferenciaSinId(psp: string): string | undefined {
  const i = psp.indexOf(SEPARADOR_REEMBOLSO_SIN_ID)
  return i > 0 ? psp.slice(0, i) : undefined
}

/**
 * Referencia sintética de un `REFUND_FAILURE` síncrono que NO creó reembolso en Wompi (B-2863): payload sin
 * `pspReference`, medio no reembolsable por API (B-2686) o rechazo definitivo al crear (422).
 *
 * Formato: `<psp de la transacción>:reembolso-fallido:<uuid>` (o `sin-psp:reembolso-fallido:<uuid>`). Única por
 * solicitud porque Saleor (`payment/utils.py::deduplicate_event`) deduplica los eventos de una transacción por
 * `pspReference` + `type`: con el psp nulo, un segundo fallo con otro importe chocaba con el anterior («already
 * exists with different amount») y el operador veía ese error en vez del motivo. No es un id de Wompi: nunca se
 * consulta (`GET /refunds/{id}`) ni cuenta como reembolso conocido en la conciliación (B-1077/B-1097).
 */
export const SEPARADOR_REEMBOLSO_FALLIDO = ':reembolso-fallido:'
const PREFIJO_SIN_PSP = 'sin-psp'

export function referenciaReembolsoFallido(pspTransaccion: string | undefined): string {
  return `${pspTransaccion || PREFIJO_SIN_PSP}${SEPARADOR_REEMBOLSO_FALLIDO}${randomUUID()}`
}

export function esReferenciaFallida(psp: string): boolean {
  return psp.includes(SEPARADOR_REEMBOLSO_FALLIDO)
}
