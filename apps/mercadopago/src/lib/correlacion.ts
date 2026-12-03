/**
 * Correlación de peticiones de la App de Mercado Pago (B-430).
 *
 * Gemelo de la parte Saleor de `apps/wompi/src/lib/correlacion.ts`: las subscriptions del manifiesto son
 * las mismas, así que las claves canónicas también (`checkoutId`, `transactionId`, `pspReference`, con los
 * mismos nombres que el storefront). Aquí no hay evento entrante de la pasarela (llega en la parte 3).
 *
 * Contrato: NUNCA lanza. Se llama antes de verificar la firma, así que el cuerpo es de un tercero: un
 * valor que no sea cadena o sea kilométrico se descarta en vez de repetirse en cada línea de log.
 */

/** Campos canónicos. Solo aparecen los que el payload traía de verdad. */
export interface CamposCorrelacion {
  checkoutId?: string
  transactionId?: string
  pspReference?: string
}

/** Mismo tope que las Apps wompi, envios y facturacion-siigo. */
export const LONGITUD_MAXIMA_VALOR = 512

function valorUtil(valor: unknown): string | undefined {
  if (typeof valor !== 'string') return undefined
  const limpio = valor.trim()
  if (!limpio || limpio.length > LONGITUD_MAXIMA_VALOR) return undefined
  return limpio
}

function prop(objeto: unknown, clave: string): unknown {
  if (typeof objeto !== 'object' || objeto === null) return undefined
  return (objeto as Record<string, unknown>)[clave]
}

export function camposDeCorrelacion(cuerpo: unknown): CamposCorrelacion {
  const campos: CamposCorrelacion = {}

  const sourceObject = prop(cuerpo, 'sourceObject')
  // Un Order (refund/cancelation) no es un checkout: solo se etiqueta si no dice otra cosa.
  const tipo = prop(sourceObject, '__typename')
  if (tipo === undefined || tipo === 'Checkout') {
    const checkoutId = valorUtil(prop(sourceObject, 'id'))
    if (checkoutId) campos.checkoutId = checkoutId
  }

  const transaction = prop(cuerpo, 'transaction')
  const transactionId = valorUtil(prop(transaction, 'id'))
  if (transactionId) campos.transactionId = transactionId

  const pspReference = valorUtil(prop(transaction, 'pspReference'))
  if (pspReference) campos.pspReference = pspReference

  return campos
}
