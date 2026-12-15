import { CLAVE_DOCUMENTO } from './documento-cliente.js'
import { CLAVE_MARCA, type MarcaFacturacion } from './idempotencia.js'
import type { ImporteBrutoNeto, LineaPedido, PedidoParaFacturar } from '../providers/siigo/mapear-factura.js'

/**
 * Cliente GraphQL de Saleor con el token de la App (B-440, parte 2 — B-2814).
 *
 * Modelo: `apps/wompi/src/lib/saleor-client.ts` (Bearer con `SALEOR_APP_TOKEN`,
 * timeout acotado), pero con `fetch` en vez de `graphql-request`: esta App no
 * tiene esa dependencia y la parte 2 no añade ninguna. `fetch` es inyectable para
 * los tests.
 *
 * El handler todavía NO lo usa (parte 3). Las queries se validan contra el esquema
 * del fork en `saleor-client.test.ts` cuando `SALEOR_SCHEMA_PATH` está definida.
 *
 * No loguea: lanza `ErrorSaleor` con el tipo de fallo y, para los errores
 * GraphQL, solo sus mensajes (Saleor no pone datos del comprador en ellos).
 */

export type TipoErrorSaleor = 'red' | 'timeout' | 'http' | 'graphql' | 'respuesta' | 'mutacion'

export class ErrorSaleor extends Error {
  constructor(
    public readonly tipo: TipoErrorSaleor,
    mensaje: string,
    public readonly status?: number,
    /** Códigos de error (extensions.exception.code de GraphQL, o `code` de la mutación). */
    public readonly codigos: readonly string[] = [],
  ) {
    super(`saleor ${tipo}: ${mensaje}${status ? ` (HTTP ${status})` : ''}`)
    this.name = 'ErrorSaleor'
  }
}

export const TIMEOUT_SALEOR_MS = 10_000

export const QUERY_PEDIDO_PARA_FACTURAR = `query PedidoParaFacturar($id: ID!) {
  order(id: $id) {
    id
    number
    total { currency gross { amount } }
    shippingPrice { gross { amount } net { amount } }
    lines {
      productSku
      productName
      variantName
      quantity
      undiscountedUnitPrice { gross { amount } net { amount } }
      undiscountedTotalPrice { gross { amount } net { amount } }
      totalPrice { gross { amount } net { amount } }
    }
    marca: privateMetafield(key: "${CLAVE_MARCA}")
    documento: privateMetafield(key: "${CLAVE_DOCUMENTO}")
  }
}`

export const MUTACION_ESCRIBIR_MARCA = `mutation EscribirMarcaFacturacion($id: ID!, $input: [MetadataInput!]!) {
  updatePrivateMetadata(id: $id, input: $input) {
    errors { field code }
  }
}`

/**
 * Pedidos pagados con su marca, para el reconciliador (B-2816). Saleor no filtra
 * por `privateMetadata` (`metadata` del `where` es solo la pública), así que se
 * listan los pedidos pagados del rango y la marca se filtra en el cliente.
 */
export const QUERY_PEDIDOS_PAGADOS = `query PedidosPagadosConMarca($first: Int!, $after: String, $where: OrderWhereInput) {
  orders(first: $first, after: $after, where: $where) {
    pageInfo { hasNextPage endCursor }
    edges { node { id number created marca: privateMetafield(key: "${CLAVE_MARCA}") } }
  }
}`

export const TAMANO_PAGINA_SALEOR = 100
/** Tope de páginas del listado: más allá se pide acotar el rango (`--desde`) en vez de truncar. */
export const MAX_PAGINAS_SALEOR = 50

interface RespuestaPedidos {
  orders: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
    edges: Array<{ node: { id: string; number: string; created: string; marca: string | null } }>
  } | null
}

/** Pedido pagado con su marca cruda (listado del reconciliador). */
export interface PedidoConMarca {
  id: string
  numero: string
  /** ISO-8601 de creación del pedido. */
  creado: string
  marcaCruda: string | null
}

interface Bruto { gross: { amount: number }; net: { amount: number } }

interface RespuestaPedido {
  order: {
    id: string
    number: string
    total: { currency: string; gross: { amount: number } }
    shippingPrice: Bruto
    lines: Array<{
      productSku: string | null
      productName: string
      variantName: string
      quantity: number
      undiscountedUnitPrice: Bruto
      undiscountedTotalPrice: Bruto
      totalPrice: Bruto
    }>
    marca: string | null
    documento?: string | null
  } | null
}

interface RespuestaMarca {
  updatePrivateMetadata: { errors: Array<{ field: string | null; code: string }> } | null
}

export interface PedidoLeido {
  id: string
  pedido: PedidoParaFacturar
  /** Valor crudo de `facturacion.siigo` (para `decidirEmision`); `null` si no hay marca. */
  marcaCruda: string | null
}

export interface OpcionesClienteSaleor {
  apiUrl: string
  token: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export interface ClienteSaleor {
  /** Pedido listo para `mapearFactura`, o `null` si Saleor no lo devuelve (inexistente). */
  leerPedido(orderId: string): Promise<PedidoLeido | null>
  /** Escribe la marca de idempotencia en `privateMetadata[facturacion.siigo]`. */
  escribirMarca(orderId: string, marca: MarcaFacturacion): Promise<void>
}

/** Lo que además necesita el reconciliador (B-2816). */
export interface ClienteSaleorReconciliacion extends ClienteSaleor {
  /** Pedidos pagados (FULL/OVERCHARGED) creados desde `desde`, con su marca. */
  listarPedidosPagados(desde: Date): Promise<PedidoConMarca[]>
}

/** Ruido de coma flotante fuera: los importes de Saleor son `Float`. */
function centavos(v: number): number {
  return Math.round(v * 100) / 100
}

function importe(m: Bruto): ImporteBrutoNeto {
  return { bruto: Number(m.gross.amount), neto: Number(m.net.amount) }
}

/**
 * Línea de Saleor → `LineaPedido`. El precio unitario va ANTES de descuento y el
 * descuento es el total de la línea (sin descontar − con descuento), que es lo que
 * espera `mapear-factura.ts`. Los descuentos de pedido que Saleor reparte en las
 * líneas quedan incluidos en `totalPrice`. Un descuento negativo no se corrige
 * aquí: lo rechaza el mapeo (`importe_invalido`), no se factura algo raro.
 */
function lineaDe(l: NonNullable<RespuestaPedido['order']>['lines'][number]): LineaPedido {
  const sinDescuento = importe(l.undiscountedTotalPrice)
  const conDescuento = importe(l.totalPrice)
  const descuento = {
    bruto: centavos(sinDescuento.bruto - conDescuento.bruto),
    neto: centavos(sinDescuento.neto - conDescuento.neto),
  }
  const nombre = l.variantName ? `${l.productName} (${l.variantName})` : l.productName
  return {
    sku: l.productSku,
    nombre,
    cantidad: l.quantity,
    precioUnitario: importe(l.undiscountedUnitPrice),
    ...(descuento.bruto !== 0 || descuento.neto !== 0 ? { descuento } : {}),
  }
}

function pedidoDe(o: NonNullable<RespuestaPedido['order']>): PedidoParaFacturar {
  return {
    number: o.number,
    moneda: o.total.currency,
    lineas: o.lines.map(lineaDe),
    envio: importe(o.shippingPrice),
    total: Number(o.total.gross.amount),
    // «Factura a nombre de» (B-3204): privateMetafield `facturacion.documento`,
    // copiado por Saleor del checkout. Vacío/ausente = consumidor final.
    cliente: o.documento?.trim() ? { documentoCrudo: o.documento } : null,
  }
}

function codigosGraphql(errores: unknown[]): string[] {
  return errores
    .map((e) => (e as { extensions?: { exception?: { code?: unknown } } })?.extensions?.exception?.code)
    .filter((c): c is string => typeof c === 'string')
}

export function crearClienteSaleor(opciones: OpcionesClienteSaleor): ClienteSaleorReconciliacion {
  const hacerFetch = opciones.fetch ?? globalThis.fetch
  const timeoutMs = opciones.timeoutMs ?? TIMEOUT_SALEOR_MS

  async function ejecutar<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    // El tope cubre la petición Y la lectura del cuerpo: cabeceras que llegan con un
    // cuerpo que nunca termina también son un timeout.
    const controlador = new AbortController()
    const temporizador = setTimeout(() => controlador.abort(), timeoutMs)
    let respuesta: Response
    let cuerpo: { data?: T | null; errors?: Array<{ message?: unknown }> } | undefined
    try {
      try {
        respuesta = await hacerFetch(opciones.apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opciones.token}` },
          body: JSON.stringify({ query, variables }),
          signal: controlador.signal,
        })
      } catch (err) {
        const nombre = (err as { name?: unknown })?.name
        if (nombre === 'AbortError' || nombre === 'TimeoutError') throw new ErrorSaleor('timeout', `sin respuesta en ${timeoutMs} ms`)
        throw new ErrorSaleor('red', err instanceof Error ? err.message : String(err))
      }
      try {
        cuerpo = (await respuesta.json()) as typeof cuerpo
      } catch {
        cuerpo = undefined
      }
      if (cuerpo === undefined && controlador.signal.aborted) {
        throw new ErrorSaleor('timeout', `cuerpo sin terminar en ${timeoutMs} ms`, respuesta.status)
      }
    } finally {
      clearTimeout(temporizador)
    }

    const errores = Array.isArray(cuerpo?.errors) ? cuerpo.errors : []
    if (errores.length > 0) {
      const mensajes = errores.map((e) => (typeof e?.message === 'string' ? e.message : '?')).join('; ')
      throw new ErrorSaleor('graphql', mensajes, respuesta.status, codigosGraphql(errores))
    }
    if (!respuesta.ok) throw new ErrorSaleor('http', 'respuesta no exitosa', respuesta.status)
    if (!cuerpo?.data) throw new ErrorSaleor('respuesta', 'respuesta sin data', respuesta.status)
    return cuerpo.data
  }

  return {
    async leerPedido(orderId) {
      const data = await ejecutar<RespuestaPedido>(QUERY_PEDIDO_PARA_FACTURAR, { id: orderId })
      if (!data.order) return null
      return { id: data.order.id, pedido: pedidoDe(data.order), marcaCruda: data.order.marca ?? null }
    },

    async escribirMarca(orderId, marca) {
      const data = await ejecutar<RespuestaMarca>(MUTACION_ESCRIBIR_MARCA, {
        id: orderId,
        input: [{ key: CLAVE_MARCA, value: JSON.stringify(marca) }],
      })
      const resultado = data.updatePrivateMetadata
      if (!resultado) throw new ErrorSaleor('respuesta', 'updatePrivateMetadata devolvió null')
      if (resultado.errors.length > 0) {
        throw new ErrorSaleor('mutacion', 'no se pudo escribir la marca', undefined, resultado.errors.map((e) => e.code))
      }
    },

    async listarPedidosPagados(desde) {
      const where = { chargeStatus: { oneOf: ['FULL', 'OVERCHARGED'] }, createdAt: { gte: desde.toISOString() } }
      const pedidos: PedidoConMarca[] = []
      let after: string | null = null
      for (let pagina = 0; pagina < MAX_PAGINAS_SALEOR; pagina++) {
        const data: RespuestaPedidos = await ejecutar<RespuestaPedidos>(QUERY_PEDIDOS_PAGADOS, { first: TAMANO_PAGINA_SALEOR, after, where })
        if (!data.orders) throw new ErrorSaleor('respuesta', 'orders devolvió null')
        for (const { node } of data.orders.edges) {
          pedidos.push({ id: node.id, numero: node.number, creado: node.created, marcaCruda: node.marca ?? null })
        }
        if (!data.orders.pageInfo.hasNextPage) return pedidos
        if (!data.orders.pageInfo.endCursor) throw new ErrorSaleor('respuesta', 'hasNextPage sin endCursor')
        after = data.orders.pageInfo.endCursor
      }
      throw new ErrorSaleor('respuesta', `más de ${MAX_PAGINAS_SALEOR} páginas de pedidos: acotar el rango con --desde`)
    },
  }
}

/** Cliente con `SALEOR_API_URL` y `SALEOR_APP_TOKEN` del entorno; lanza si faltan (sin citar valores). */
export function clienteSaleorDesdeEntorno(
  env: NodeJS.ProcessEnv = process.env,
  extra: Pick<OpcionesClienteSaleor, 'fetch' | 'timeoutMs'> = {},
): ClienteSaleorReconciliacion {
  const apiUrl = env.SALEOR_API_URL?.trim()
  const token = env.SALEOR_APP_TOKEN?.trim()
  if (!apiUrl || !token) throw new Error('SALEOR_API_URL o SALEOR_APP_TOKEN no están configuradas')
  return crearClienteSaleor({ ...extra, apiUrl, token })
}
