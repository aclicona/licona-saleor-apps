import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { validarSubscriptions } from '@licona/webhook-utils'
import { mapearFactura } from '../providers/siigo/mapear-factura.js'
import {
  ErrorSaleor,
  MAX_PAGINAS_SALEOR,
  MUTACION_ESCRIBIR_MARCA,
  QUERY_PEDIDOS_NOTA_CREDITO,
  QUERY_PEDIDOS_PAGADOS,
  QUERY_PEDIDO_DEVOLUCION,
  QUERY_PEDIDO_POR_NUMERO,
  QUERY_PEDIDO_PARA_FACTURAR,
  clienteSaleorDesdeEntorno,
  crearClienteSaleor,
} from './saleor-client.js'

const json = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })

function dobleFetch(...pasos: Array<Response | Error | ((init: RequestInit) => Promise<Response>)>) {
  const llamadas: Array<{ url: string; init: RequestInit }> = []
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    llamadas.push({ url: String(url), init: init ?? {} })
    const paso = pasos.shift()
    if (!paso) throw new Error('doble sin más respuestas')
    if (paso instanceof Error) throw paso
    if (typeof paso === 'function') return paso(init ?? {})
    return paso
  })
  return { fetch: fn as unknown as typeof fetch, llamadas }
}

/** Cabeceras con `status` y un cuerpo que nunca termina; solo el abort de la señal lo corta. */
const cuerpoInterminable = (status: number) => (init: RequestInit) => {
  const flujo = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"id": "uuid-'))
      init.signal?.addEventListener('abort', () => c.error(new DOMException('abortado', 'AbortError')))
    },
  })
  return Promise.resolve(new Response(flujo, { status, headers: { 'Content-Type': 'application/json' } }))
}

const cliente = (f: typeof fetch, timeoutMs?: number) =>
  crearClienteSaleor({ apiUrl: 'https://saleor.test/graphql/', token: 'tok-app', fetch: f, timeoutMs })

const dinero = (bruto: number, neto: number) => ({ gross: { amount: bruto }, net: { amount: neto } })

const ORDEN = {
  id: 'T3JkZXI6MQ==',
  number: '1002',
  total: { currency: 'COP', gross: { amount: 349200 } },
  shippingPrice: dinero(0, 0),
  lines: [
    {
      productSku: 'BOL-CUE-01',
      productName: 'Bolso de cuero',
      variantName: '',
      quantity: 1,
      undiscountedUnitPrice: dinero(238000, 200000),
      undiscountedTotalPrice: dinero(238000, 200000),
      totalPrice: dinero(214200, 180000),
    },
    {
      productSku: 'LIB-ARTE',
      productName: 'Libro de arte',
      variantName: 'Tapa dura',
      quantity: 3,
      undiscountedUnitPrice: dinero(45000, 45000),
      undiscountedTotalPrice: dinero(135000, 135000),
      totalPrice: dinero(135000, 135000),
    },
  ],
  marca: null,
  documento: null,
}

async function errorDe(p: Promise<unknown>): Promise<ErrorSaleor> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(ErrorSaleor)
    return e as ErrorSaleor
  }
  throw new Error('se esperaba ErrorSaleor')
}

describe('cliente de Saleor: leerPedido', () => {
  it('manda la query con el token de la App y el id', async () => {
    const { fetch, llamadas } = dobleFetch(json({ data: { order: ORDEN } }))
    await cliente(fetch).leerPedido('T3JkZXI6MQ==')
    const [{ url, init }] = llamadas
    expect(url).toBe('https://saleor.test/graphql/')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-app')
    expect(JSON.parse(init.body as string)).toEqual({ query: QUERY_PEDIDO_PARA_FACTURAR, variables: { id: 'T3JkZXI6MQ==' } })
  })

  it('convierte el pedido al tipo de mapear-factura (precio sin descontar + descuento de línea)', async () => {
    const { fetch } = dobleFetch(json({ data: { order: ORDEN } }))
    const r = await cliente(fetch).leerPedido('T3JkZXI6MQ==')
    expect(r).toEqual({
      id: 'T3JkZXI6MQ==',
      marcaCruda: null,
      pedido: {
        number: '1002',
        moneda: 'COP',
        envio: { bruto: 0, neto: 0 },
        total: 349200,
        cliente: null,
        lineas: [
          {
            sku: 'BOL-CUE-01',
            nombre: 'Bolso de cuero',
            cantidad: 1,
            precioUnitario: { bruto: 238000, neto: 200000 },
            descuento: { bruto: 23800, neto: 20000 },
          },
          { sku: 'LIB-ARTE', nombre: 'Libro de arte (Tapa dura)', cantidad: 3, precioUnitario: { bruto: 45000, neto: 45000 } },
        ],
      },
    })
  })

  it('la query pide el privateMetafield del documento', () => {
    expect(QUERY_PEDIDO_PARA_FACTURAR).toContain('documento: privateMetafield(key: "facturacion.documento")')
  })

  it('con documento en el pedido, lo pasa crudo al cliente; sin él (o vacío), cliente null', async () => {
    const crudo = '{"tipo":"CC","numero":"1020304050"}'
    const con = await cliente(dobleFetch(json({ data: { order: { ...ORDEN, documento: crudo } } })).fetch).leerPedido('x')
    expect(con!.pedido.cliente).toEqual({ documentoCrudo: crudo })
    const vacio = await cliente(dobleFetch(json({ data: { order: { ...ORDEN, documento: '  ' } } })).fetch).leerPedido('x')
    expect(vacio!.pedido.cliente).toBeNull()
    const sin = await cliente(dobleFetch(json({ data: { order: ORDEN } })).fetch).leerPedido('x')
    expect(sin!.pedido.cliente).toBeNull()
  })

  it('el pedido leído cuadra en mapearFactura', async () => {
    const { fetch } = dobleFetch(json({ data: { order: ORDEN } }))
    const r = await cliente(fetch).leerPedido('x')
    const catalogo = { documentoId: 1, vendedorId: 2, formaPagoId: 3, impuestoIvaId: 4, codigoEnvio: 'ENV', preciosIncluyenIva: false }
    const cuerpo = mapearFactura(r!.pedido, catalogo, new Date('2026-12-03T15:00:00Z'))
    expect(cuerpo.payments[0].value).toBe(349200)
  })

  it('quita el ruido de coma flotante del descuento y lee la marca cruda', async () => {
    const orden = {
      ...ORDEN,
      marca: '{"estado":"emitida","intentos":1}',
      lines: [{ ...ORDEN.lines[0], undiscountedTotalPrice: dinero(0.3, 0.3), totalPrice: dinero(0.1, 0.1) }],
    }
    const { fetch } = dobleFetch(json({ data: { order: orden } }))
    const r = await cliente(fetch).leerPedido('x')
    expect(r!.pedido.lineas[0].descuento).toEqual({ bruto: 0.2, neto: 0.2 })
    expect(r!.marcaCruda).toBe('{"estado":"emitida","intentos":1}')
  })

  it('pedido inexistente → null', async () => {
    const { fetch } = dobleFetch(json({ data: { order: null } }))
    expect(await cliente(fetch).leerPedido('x')).toBeNull()
  })

  it('error GraphQL → ErrorSaleor graphql con el código de Saleor', async () => {
    const cuerpo = {
      data: { order: null },
      errors: [{ message: 'You need one of the following permissions: MANAGE_ORDERS', extensions: { exception: { code: 'PermissionDenied' } } }],
    }
    const { fetch } = dobleFetch(json(cuerpo))
    const e = await errorDe(cliente(fetch).leerPedido('x'))
    expect(e).toMatchObject({ tipo: 'graphql', codigos: ['PermissionDenied'] })
    expect(e.message).toContain('MANAGE_ORDERS')
  })

  it('HTTP no-2xx sin errores GraphQL → ErrorSaleor http', async () => {
    const { fetch } = dobleFetch(new Response('Bad gateway', { status: 502 }))
    expect(await errorDe(cliente(fetch).leerPedido('x'))).toMatchObject({ tipo: 'http', status: 502 })
  })

  it('2xx sin data → ErrorSaleor respuesta', async () => {
    const { fetch } = dobleFetch(json({}))
    expect(await errorDe(cliente(fetch).leerPedido('x'))).toMatchObject({ tipo: 'respuesta' })
  })

  it('fallo de red → ErrorSaleor red', async () => {
    const { fetch } = dobleFetch(new TypeError('fetch failed'))
    expect(await errorDe(cliente(fetch).leerPedido('x'))).toMatchObject({ tipo: 'red' })
  })

  it('timeout → ErrorSaleor timeout', async () => {
    const colgado = (init: RequestInit) =>
      new Promise<Response>((_r, rechazar) =>
        init.signal?.addEventListener('abort', () => rechazar(new DOMException('abortado', 'AbortError'))),
      )
    const { fetch } = dobleFetch(colgado)
    expect(await errorDe(cliente(fetch, 5).leerPedido('x'))).toMatchObject({ tipo: 'timeout' })
  })

  it('cabeceras 200 y cuerpo que nunca termina → vence el tope → ErrorSaleor timeout', async () => {
    const { fetch } = dobleFetch(cuerpoInterminable(200))
    expect(await errorDe(cliente(fetch, 5).leerPedido('x'))).toMatchObject({ tipo: 'timeout', status: 200 })
  })
})

describe('cliente de Saleor: escribirMarca', () => {
  const marca = { estado: 'emitida' as const, siigoId: 'uuid-1', nombre: 'FV-1-22', intentos: 1 }

  it('escribe facturacion.siigo en privateMetadata con updatePrivateMetadata', async () => {
    const { fetch, llamadas } = dobleFetch(json({ data: { updatePrivateMetadata: { errors: [] } } }))
    await cliente(fetch).escribirMarca('T3JkZXI6MQ==', marca)
    const cuerpo = JSON.parse(llamadas[0].init.body as string)
    expect(cuerpo.query).toBe(MUTACION_ESCRIBIR_MARCA)
    expect(cuerpo.variables).toEqual({ id: 'T3JkZXI6MQ==', input: [{ key: 'facturacion.siigo', value: JSON.stringify(marca) }] })
  })

  it('errores de la mutación → ErrorSaleor mutacion con los códigos', async () => {
    const { fetch } = dobleFetch(json({ data: { updatePrivateMetadata: { errors: [{ field: 'id', code: 'NOT_FOUND' }] } } }))
    expect(await errorDe(cliente(fetch).escribirMarca('x', marca))).toMatchObject({ tipo: 'mutacion', codigos: ['NOT_FOUND'] })
  })

  it('mutación nula → ErrorSaleor respuesta', async () => {
    const { fetch } = dobleFetch(json({ data: { updatePrivateMetadata: null } }))
    expect(await errorDe(cliente(fetch).escribirMarca('x', marca))).toMatchObject({ tipo: 'respuesta' })
  })

  it('error GraphQL en la mutación → ErrorSaleor graphql', async () => {
    const { fetch } = dobleFetch(json({ data: null, errors: [{ message: 'boom' }] }))
    expect(await errorDe(cliente(fetch).escribirMarca('x', marca))).toMatchObject({ tipo: 'graphql' })
  })
})

describe('cliente de Saleor: listarPedidosPagados (reconciliador, B-2816)', () => {
  const nodo = (n: number, marca: string | null = null) => ({
    node: { id: `id-${n}`, number: String(n), created: '2026-12-01T10:00:00+00:00', marca },
  })
  const pagina = (nodos: unknown[], hasNextPage: boolean, endCursor: string | null = null) =>
    json({ data: { orders: { pageInfo: { hasNextPage, endCursor }, edges: nodos } } })

  it('filtra pagados desde la fecha y pagina con el cursor', async () => {
    const { fetch, llamadas } = dobleFetch(
      pagina([nodo(1), nodo(2, '{"estado":"pendiente","intentos":1}')], true, 'c1'),
      pagina([nodo(3)], false),
    )
    const r = await cliente(fetch).listarPedidosPagados(new Date('2026-11-01T00:00:00Z'))
    expect(r).toEqual([
      { id: 'id-1', numero: '1', creado: '2026-12-01T10:00:00+00:00', marcaCruda: null },
      { id: 'id-2', numero: '2', creado: '2026-12-01T10:00:00+00:00', marcaCruda: '{"estado":"pendiente","intentos":1}' },
      { id: 'id-3', numero: '3', creado: '2026-12-01T10:00:00+00:00', marcaCruda: null },
    ])
    const v1 = JSON.parse(llamadas[0].init.body as string)
    expect(v1.query).toBe(QUERY_PEDIDOS_PAGADOS)
    expect(v1.variables).toEqual({
      first: 100,
      after: null,
      where: { chargeStatus: { oneOf: ['FULL', 'OVERCHARGED'] }, createdAt: { gte: '2026-11-01T00:00:00.000Z' } },
    })
    expect(JSON.parse(llamadas[1].init.body as string).variables.after).toBe('c1')
  })

  it('más páginas que el tope → ErrorSaleor respuesta (no se devuelve un listado truncado)', async () => {
    const pasos = Array.from({ length: MAX_PAGINAS_SALEOR }, (_, i) => pagina([nodo(i)], true, `c${i}`))
    const { fetch } = dobleFetch(...pasos)
    expect(await errorDe(cliente(fetch).listarPedidosPagados(new Date()))).toMatchObject({ tipo: 'respuesta' })
  })

  it('hasNextPage sin endCursor → ErrorSaleor respuesta (no vuelve a la primera página)', async () => {
    const { fetch } = dobleFetch(pagina([nodo(1)], true, null))
    expect(await errorDe(cliente(fetch).listarPedidosPagados(new Date()))).toMatchObject({ tipo: 'respuesta' })
  })

  it('orders nulo (sin permiso) → ErrorSaleor respuesta', async () => {
    const { fetch } = dobleFetch(json({ data: { orders: null } }))
    expect(await errorDe(cliente(fetch).listarPedidosPagados(new Date()))).toMatchObject({ tipo: 'respuesta' })
  })
})

describe('clienteSaleorDesdeEntorno', () => {
  it('lanza sin citar valores si falta la configuración', () => {
    expect(() => clienteSaleorDesdeEntorno({ SALEOR_API_URL: 'https://s.test/graphql/' })).toThrow('SALEOR_APP_TOKEN')
  })

  it('usa SALEOR_API_URL y SALEOR_APP_TOKEN', async () => {
    const { fetch, llamadas } = dobleFetch(json({ data: { order: null } }))
    await clienteSaleorDesdeEntorno({ SALEOR_API_URL: 'https://s.test/graphql/', SALEOR_APP_TOKEN: 'tok-env' }, { fetch }).leerPedido('x')
    expect(llamadas[0].url).toBe('https://s.test/graphql/')
    expect((llamadas[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok-env')
  })
})

// El esquema vive en el fork (como en wompi): se valida cuando SALEOR_SCHEMA_PATH está definida.
describe.skipIf(!process.env.SALEOR_SCHEMA_PATH)('documentos GraphQL contra el esquema del fork', () => {
  it('la query y la mutación son válidas', () => {
    const esquema = readFileSync(process.env.SALEOR_SCHEMA_PATH as string, 'utf8')
    expect(
      validarSubscriptions(
        [
          { name: 'PedidoParaFacturar', query: QUERY_PEDIDO_PARA_FACTURAR },
          { name: 'EscribirMarcaFacturacion', query: MUTACION_ESCRIBIR_MARCA },
          { name: 'PedidosPagadosConMarca', query: QUERY_PEDIDOS_PAGADOS },
          { name: 'PedidoDevuelto', query: QUERY_PEDIDO_DEVOLUCION },
          { name: 'PedidoPorNumero', query: QUERY_PEDIDO_POR_NUMERO },
          { name: 'PedidosConNotaCredito', query: QUERY_PEDIDOS_NOTA_CREDITO },
        ],
        esquema,
      ),
    ).toEqual([])
  })
})
