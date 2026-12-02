import type { WompiTransaction } from './wompi-client.js'

export interface Busqueda {
  reference: string
  /** Importe esperado en centavos: defensa en profundidad contra asociar una transacción de otro importe. */
  centavos: number
  /** Presente solo en el 422 duplicado: Wompi afirma que la referencia existe, así que no encontrarla es una contradicción. */
  detalle?: unknown
}

/**
 * Busca en Wompi la transacción de esta `reference` (B-1095). Solo si queda plazo; devuelve la transacción únicamente
 * si hay UNA coincidencia exacta con el importe y la moneda esperados. Cero (aún no indexada / nunca creada), varias
 * (no debería: Wompi exige referencia única; no se adivina), importe o moneda distintos, o cualquier fallo ->
 * `undefined`, y el llamador responde ACTION_REQUIRED sin pspReference. Las anomalías que ningún reintento arregla
 * se registran con «revisión humana» (B-1090).
 */
export async function buscarPorReferencia(
  client: { findTransactionsByReference(reference: string, plazo?: AbortSignal): Promise<WompiTransaction[]> } | undefined,
  { reference, centavos, detalle }: Busqueda,
  plazo: AbortSignal,
  log: { warn: (o: object, m: string) => void; error: (o: object, m: string) => void },
): Promise<WompiTransaction | undefined> {
  if (!client || plazo.aborted) return undefined
  try {
    // Defensa en profundidad: aunque el cliente ya filtra, aquí no se mapea nada con otra referencia.
    const exactas = (await client.findTransactionsByReference(reference, plazo)).filter((t) => t.reference === reference)
    if (exactas.length === 1) {
      const t = exactas[0]
      if (t.amount_in_cents === centavos && t.currency === 'COP') return t
      log.error(
        { reference, pspReference: t.id, esperadoCentavos: centavos, recibidoCentavos: t.amount_in_cents, moneda: t.currency },
        'La transacción hallada por reference no coincide en importe o moneda: no se asocia a la sesión — requiere revisión humana',
      )
      return undefined
    }
    if (detalle !== undefined) {
      log.error(
        { reference, coincidencias: exactas.length, detalleReferencia: detalle },
        'Wompi dice que la referencia ya existe pero la búsqueda no devuelve una única transacción — requiere revisión humana',
      )
    } else {
      log.warn({ reference, coincidencias: exactas.length }, 'Búsqueda por reference sin una coincidencia única; no se asocia ninguna transacción')
    }
  } catch (err) {
    log.error({ err, reference }, 'Falló la búsqueda por reference en Wompi; se responde sin pspReference')
  }
  return undefined
}
