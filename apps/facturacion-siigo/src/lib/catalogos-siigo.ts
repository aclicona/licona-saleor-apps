import { leerPagina, type ClienteSiigoLectura, type ParametrosConsulta } from '../providers/siigo/cliente.js'

/**
 * Catálogos de la cuenta de Siigo que hay que conocer para configurar la App
 * (B-440 parte 4, B-2816): ids de `SIIGO_DOCUMENTO_ID`, `SIIGO_VENDEDOR_ID`,
 * `SIIGO_FORMA_PAGO_ID`, `SIIGO_IMPUESTO_IVA_ID` y el código de `SIIGO_CODIGO_ENVIO`
 * (y los códigos de producto, que deben coincidir con los SKU de Saleor).
 *
 * Solo lectura. Imprime ÚNICAMENTE los campos de la lista blanca de cada catálogo:
 * nada de correos ni identificaciones de los usuarios de Siigo, y nunca
 * credenciales, tokens ni cabeceras (el cliente no los expone y sus errores no
 * los llevan). Forma de las respuestas tomada de la documentación de Siigo, NO
 * verificada en real.
 */

export interface Catalogo {
  titulo: string
  /** Variable de entorno que se configura con este catálogo. */
  variable: string
  ruta: string
  params?: ParametrosConsulta
  /** Responde `{ pagination, results }`: se pide página a página. */
  paginado?: boolean
  campos: readonly string[]
}

export const CATALOGOS: readonly Catalogo[] = [
  {
    titulo: 'Tipos de comprobante de factura de venta',
    variable: 'SIIGO_DOCUMENTO_ID',
    ruta: '/v1/document-types',
    params: { type: 'FV' },
    campos: ['id', 'code', 'name', 'electronic_type', 'active'],
  },
  { titulo: 'Usuarios (vendedores)', variable: 'SIIGO_VENDEDOR_ID', ruta: '/v1/users', paginado: true, campos: ['id', 'first_name', 'last_name', 'active'] },
  {
    titulo: 'Formas de pago de factura de venta',
    variable: 'SIIGO_FORMA_PAGO_ID',
    ruta: '/v1/payment-types',
    params: { document_type: 'FV' },
    campos: ['id', 'name', 'type', 'active'],
  },
  { titulo: 'Impuestos', variable: 'SIIGO_IMPUESTO_IVA_ID', ruta: '/v1/taxes', campos: ['id', 'name', 'type', 'percentage', 'active'] },
  {
    titulo: 'Productos (code = SKU de Saleor)',
    variable: 'SIIGO_CODIGO_ENVIO',
    ruta: '/v1/products',
    paginado: true,
    campos: ['code', 'name', 'active'],
  },
]

export const TAMANO_PAGINA_CATALOGO = 100
/** Tope de páginas por catálogo; si se alcanza se avisa de que el listado quedó cortado. */
export const MAX_PAGINAS_CATALOGO = 20

type Consulta = Pick<ClienteSiigoLectura, 'consultar'>

function formatearElemento(elemento: unknown, campos: readonly string[]): string {
  const e = (elemento ?? {}) as Record<string, unknown>
  return campos
    .filter((c) => ['string', 'number', 'boolean'].includes(typeof e[c]))
    .map((c) => `${c}=${String(e[c])}`)
    .join(' ')
}

/**
 * Elementos del catálogo. Los paginados (`{ pagination, results }`) se piden con
 * `page`/`page_size` explícitos desde la primera página: sin `page_size` Siigo usa
 * su tamaño por defecto y pedir la página 2 con otro tamaño saltaría elementos.
 */
async function elementos(siigo: Consulta, c: Catalogo): Promise<{ items: unknown[]; cortado: boolean }> {
  if (!c.paginado) {
    const datos = await siigo.consultar(c.ruta, c.params)
    const items = Array.isArray(datos) ? datos : leerPagina(datos)?.results
    if (!items) throw new Error('respuesta con forma desconocida')
    return { items, cortado: false }
  }
  const items: unknown[] = []
  for (let page = 1; page <= MAX_PAGINAS_CATALOGO; page++) {
    const datos = await siigo.consultar(c.ruta, { ...c.params, page, page_size: TAMANO_PAGINA_CATALOGO })
    if (Array.isArray(datos) && page === 1) return { items: datos, cortado: false }
    const pagina = leerPagina(datos)
    if (!pagina) throw new Error('respuesta con forma desconocida')
    items.push(...pagina.results)
    if (pagina.totalResults === null || items.length >= pagina.totalResults || pagina.results.length === 0) {
      return { items, cortado: false }
    }
  }
  return { items, cortado: true }
}

async function listarCatalogo(siigo: Consulta, c: Catalogo): Promise<string[]> {
  const cabecera = `## ${c.titulo} → ${c.variable}  (GET ${c.ruta})`
  try {
    const { items, cortado } = await elementos(siigo, c)
    const lineas = items.map((i) => `  ${formatearElemento(i, c.campos)}`)
    if (items.length === 0) lineas.push('  (vacío)')
    if (cortado) lineas.push(`  … listado cortado en ${MAX_PAGINAS_CATALOGO} páginas`)
    return [cabecera, ...lineas]
  } catch (err) {
    // ErrorSiigo no lleva credenciales ni tokens; un error ajeno se resume por su mensaje.
    return [cabecera, `  no se pudo consultar: ${err instanceof Error ? err.message : String(err)}`]
  }
}

/** Texto con los cinco catálogos, en orden. Un catálogo que falla no corta los demás. */
export async function listarCatalogos(siigo: Consulta): Promise<string[]> {
  const lineas: string[] = []
  for (const c of CATALOGOS) lineas.push(...(await listarCatalogo(siigo, c)), '')
  return lineas
}
