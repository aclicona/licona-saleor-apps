/**
 * Documento del cliente para «factura a nombre de» (B-3204).
 *
 * El storefront guarda en la privateMetadata del checkout la clave
 * `facturacion.documento` con un JSON `{"tipo","numero","dv"?}`; Saleor la copia
 * al pedido. La regla de validación se REPITE aquí a propósito (sin dependencia
 * cruzada con el storefront): la App no confía en lo que viene de fuera.
 *
 * Función pura, sin logs: el valor es un dato personal y nunca debe salir de aquí
 * (ni en mensajes de error).
 */

export type TipoDocumento = 'CC' | 'CE' | 'NIT'

export const CLAVE_DOCUMENTO = 'facturacion.documento'

export interface DocumentoCliente {
  tipo: TipoDocumento
  /** Solo dígitos, sin cero inicial. En NIT es la base SIN dígito de verificación. */
  numero: string
  /** Solo NIT. */
  dv?: string
}

const TIPOS: readonly string[] = ['CC', 'CE', 'NIT']
const SOLO_DIGITOS = /^[1-9][0-9]*$/
const PESOS_DIAN = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71]

/** Dígito de verificación de un NIT (algoritmo DIAN: pesos desde el dígito más a la derecha). */
export function digitoVerificacionNit(base: string): string {
  let suma = 0
  for (let i = 0; i < base.length; i++) {
    suma += Number(base[base.length - 1 - i]) * PESOS_DIAN[i]!
  }
  const r = suma % 11
  return String(r < 2 ? r : 11 - r)
}

function longitudValida(tipo: TipoDocumento, numero: string): boolean {
  return tipo === 'NIT' ? numero.length >= 5 && numero.length <= 10 : numero.length >= 4 && numero.length <= 10
}

/** `null` = ilegible o inválido. */
export function leerDocumentoCliente(crudo: string): DocumentoCliente | null {
  let valor: unknown
  try {
    valor = JSON.parse(crudo)
  } catch {
    return null
  }
  if (typeof valor !== 'object' || valor === null || Array.isArray(valor)) return null
  const { tipo, numero, dv } = valor as Record<string, unknown>
  if (typeof tipo !== 'string' || !TIPOS.includes(tipo)) return null
  if (typeof numero !== 'string' || !SOLO_DIGITOS.test(numero)) return null
  const t = tipo as TipoDocumento
  if (!longitudValida(t, numero)) return null
  if (t !== 'NIT') return { tipo: t, numero }
  if (typeof dv !== 'string' || !/^[0-9]$/.test(dv) || dv !== digitoVerificacionNit(numero)) return null
  return { tipo: t, numero, dv }
}
