/**
 * Idempotencia de la emisión de facturas (B-440).
 *
 * Saleor reintenta los webhooks asíncronos y ORDER_FULLY_PAID puede llegar más
 * de una vez para el mismo pedido. Una factura electrónica emitida ante la DIAN
 * no se puede «des-emitir» (solo anular con nota crédito), así que la decisión
 * de emitir se toma sobre una marca en el `privateMetadata` del pedido, clave
 * `facturacion.siigo`, con un JSON:
 *
 *   { estado, siigoId?, nombre?, intentoEn?, intentos, codigo?, nonce? }
 *
 * Esta función es PURA: decide a partir del valor crudo de la marca (string o
 * ausente). Leer y escribir la marca en Saleor: `orquestar-emision.ts` (parte 3).
 *
 * Principio: ante la duda, NO emitir. Lo único que emite automáticamente es
 * «no hay marca» o `pendiente`. Una marca ilegible (JSON corrupto, estado
 * desconocido) se trata como `revision_humana`: podría ser una factura ya emitida
 * cuyo registro se estropeó, y emitir otra sería duplicarla ante la DIAN.
 */

export const CLAVE_MARCA = 'facturacion.siigo'

/** Marca del aviso de nota crédito pendiente (B-3205); ver `nota-credito.ts`. Vive aquí para no hacer un import circular. */
export const CLAVE_NOTA_CREDITO = 'facturacion.siigo.nota_credito'

export const ESTADOS = ['en_curso', 'emitida', 'pendiente', 'error', 'revision_humana'] as const
export type EstadoFacturacion = (typeof ESTADOS)[number]

export interface MarcaFacturacion {
  estado: EstadoFacturacion
  /** Id del comprobante en Siigo (cuando ya se creó). */
  siigoId?: string
  /** Nombre del comprobante en Siigo, p. ej. `FV-1-123`. */
  nombre?: string
  /** ISO-8601 del último intento. */
  intentoEn?: string
  intentos: number
  /**
   * Código del último fallo (parte 3): `mapeo:<código>`, `siigo:<clase>:<HTTP>[:<Errors[].Code>]`.
   * Sin datos personales: solo códigos.
   */
  codigo?: string
  /**
   * Nonce único de la marca `en_curso`: la relectura lo compara para distinguir a
   * dos escritores con el mismo reloj y el mismo nº de intento. Opcional (marcas viejas).
   */
  nonce?: string
}

export type MotivoNoEmitir =
  | 'ya_emitida'
  | 'emision_en_curso'
  | 'requiere_revision_humana'
  | 'error_previo'
  | 'marca_ilegible'

export type DecisionEmision =
  | { emitir: true; marca: MarcaFacturacion | null }
  | { emitir: false; motivo: MotivoNoEmitir; marca: MarcaFacturacion }

/** Resultado de leer la marca: válida, ausente o ilegible. */
export type LecturaMarca =
  | { tipo: 'ausente' }
  | { tipo: 'valida'; marca: MarcaFacturacion }
  | { tipo: 'ilegible' }

function esTextoOpcional(v: unknown): v is string | undefined {
  return v === undefined || typeof v === 'string'
}

/** Parser tolerante: nunca lanza. */
export function leerMarca(cruda: string | null | undefined): LecturaMarca {
  if (cruda === null || cruda === undefined || cruda.trim() === '') return { tipo: 'ausente' }
  let datos: unknown
  try {
    datos = JSON.parse(cruda)
  } catch {
    return { tipo: 'ilegible' }
  }
  if (typeof datos !== 'object' || datos === null || Array.isArray(datos)) return { tipo: 'ilegible' }
  const d = datos as Record<string, unknown>
  if (typeof d.estado !== 'string' || !(ESTADOS as readonly string[]).includes(d.estado)) return { tipo: 'ilegible' }
  if (typeof d.intentos !== 'number' || !Number.isInteger(d.intentos) || d.intentos < 0) return { tipo: 'ilegible' }
  if (
    !esTextoOpcional(d.siigoId) ||
    !esTextoOpcional(d.nombre) ||
    !esTextoOpcional(d.intentoEn) ||
    !esTextoOpcional(d.codigo) ||
    !esTextoOpcional(d.nonce)
  ) {
    return { tipo: 'ilegible' }
  }
  return {
    tipo: 'valida',
    marca: {
      estado: d.estado as EstadoFacturacion,
      intentos: d.intentos,
      ...(d.siigoId !== undefined ? { siigoId: d.siigoId } : {}),
      ...(d.nombre !== undefined ? { nombre: d.nombre } : {}),
      ...(d.intentoEn !== undefined ? { intentoEn: d.intentoEn } : {}),
      ...(d.codigo !== undefined ? { codigo: d.codigo } : {}),
      ...(d.nonce !== undefined ? { nonce: d.nonce } : {}),
    },
  }
}

const MOTIVO_POR_ESTADO: Record<Exclude<EstadoFacturacion, 'pendiente'>, MotivoNoEmitir> = {
  emitida: 'ya_emitida',
  en_curso: 'emision_en_curso',
  revision_humana: 'requiere_revision_humana',
  // `error` no reintenta solo: un fallo pudo dejar la factura creada en Siigo
  // sin que lo sepamos (timeout tras el POST). Reintentar es decisión humana.
  error: 'error_previo',
}

/** Decide si se emite la factura según la marca cruda del `privateMetadata`. */
export function decidirEmision(marcaCruda: string | null | undefined): DecisionEmision {
  const lectura = leerMarca(marcaCruda)
  if (lectura.tipo === 'ausente') return { emitir: true, marca: null }
  if (lectura.tipo === 'ilegible') {
    return { emitir: false, motivo: 'marca_ilegible', marca: { estado: 'revision_humana', intentos: 0 } }
  }
  const { marca } = lectura
  if (marca.estado === 'pendiente') return { emitir: true, marca }
  return { emitir: false, motivo: MOTIVO_POR_ESTADO[marca.estado], marca }
}
