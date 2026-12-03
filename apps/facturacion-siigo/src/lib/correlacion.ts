/**
 * Correlación de peticiones de la App de facturación electrónica (Siigo).
 *
 * Gemelo reducido de apps/envios/src/lib/correlacion.ts: mismas garantías. Aquí
 * el payload de ORDER_FULLY_PAID trae `order.id` (ver la subscription en
 * `manifest.ts`), así que el nombre canónico es `orderId`.
 *
 * Contrato: NUNCA lanza. Se llama antes de verificar la firma, así que el
 * cuerpo es de un tercero: un valor que no sea cadena o sea kilométrico se
 * descarta en vez de repetirse en cada línea de log.
 */

export interface CamposCorrelacion {
  orderId?: string
}

/** Mismo tope que las Apps wompi y envios. */
export const LONGITUD_MAXIMA_VALOR = 512

export function camposDeCorrelacion(cuerpo: unknown): CamposCorrelacion {
  const order = typeof cuerpo === 'object' && cuerpo !== null ? (cuerpo as Record<string, unknown>).order : undefined
  const id = typeof order === 'object' && order !== null ? (order as Record<string, unknown>).id : undefined
  if (typeof id !== 'string') return {}
  const limpio = id.trim()
  if (!limpio || limpio.length > LONGITUD_MAXIMA_VALOR) return {}
  return { orderId: limpio }
}
