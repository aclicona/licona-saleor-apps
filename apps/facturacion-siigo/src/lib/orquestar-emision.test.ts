import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { ConfigSiigo } from '../config.js'
import { ErrorSiigo, type ClienteSiigo, type FacturaCreada } from '../providers/siigo/cliente.js'
import type { CuerpoFacturaSiigo, PedidoParaFacturar } from '../providers/siigo/mapear-factura.js'
import { leerMarca, type MarcaFacturacion } from './idempotencia.js'
import { INTENTOS_SALEOR, crearOrquestadorEmision, type LoggerEmision } from './orquestar-emision.js'
import { ErrorSaleor, type ClienteSaleor, type PedidoLeido } from './saleor-client.js'

const ORDER_ID = 'T3JkZXI6MQ=='
const INSTANTE = new Date('2026-12-03T04:30:00Z')
const FACTURA: FacturaCreada = { id: 'siigo-uuid-1', nombre: 'FV-1-77', numero: 77 }

const CONFIG: ConfigSiigo = {
  username: 'u',
  accessKey: 'k',
  partnerId: 'p',
  apiUrl: 'https://api.siigo.com',
  documentoId: 24446,
  vendedorId: 629,
  formaPagoId: 5636,
  impuestoIvaId: 13156,
  codigoEnvio: 'ENVIO',
  preciosIncluyenIva: true,
  enviarDian: false,
}

/** Pedido con datos personales en el nombre de la línea, para el candado de logs. */
function pedidoBase(): PedidoParaFacturar {
  const p = JSON.parse(
    readFileSync(new URL('../providers/siigo/fixtures/pedido-consumidor-final.json', import.meta.url), 'utf8'),
  ) as PedidoParaFacturar
  return { ...p, cliente: { documentoCrudo: JSON.stringify({ tipo: 'CC', numero: '1020304050' }) } }
}

/**
 * Doble de Saleor con privateMetadata en memoria. `fallos` hace fallar la n-ésima
 * llamada de cada operación (1-indexado) o todas (`'siempre'`).
 */
function saleorDoble(opciones: {
  marcaInicial?: string | null
  pedido?: PedidoParaFacturar | null
  fallarLectura?: number[] | 'siempre'
  fallarEscritura?: number[] | 'siempre'
  /** Simula a otro escritor: cambia la marca justo después de nuestra escritura en_curso. */
  pisarTrasEnCurso?: string
} = {}) {
  // privateMetadata por pedido; `marcaInicial` es la de cualquier pedido aún no escrito.
  const marcas = new Map<string, string | null>()
  const marcaDe = (id: string) => (marcas.has(id) ? marcas.get(id)! : (opciones.marcaInicial ?? null))
  const pedido = opciones.pedido === undefined ? pedidoBase() : opciones.pedido
  let lecturas = 0
  let escrituras = 0
  const escritas: MarcaFacturacion[] = []
  const falla = (regla: number[] | 'siempre' | undefined, n: number) => regla === 'siempre' || (regla?.includes(n) ?? false)

  const cliente: ClienteSaleor = {
    async leerPedido(id): Promise<PedidoLeido | null> {
      lecturas++
      await Promise.resolve()
      if (falla(opciones.fallarLectura, lecturas)) throw new ErrorSaleor('timeout', 'sin respuesta')
      if (!pedido) return null
      return { id, pedido, marcaCruda: marcaDe(id) }
    },
    async escribirMarca(id, nueva) {
      escrituras++
      await Promise.resolve()
      if (falla(opciones.fallarEscritura, escrituras)) throw new ErrorSaleor('mutacion', 'no', undefined, ['GRAPHQL_ERROR'])
      escritas.push(nueva)
      marcas.set(id, JSON.stringify(nueva))
      if (nueva.estado === 'en_curso' && opciones.pisarTrasEnCurso) marcas.set(id, opciones.pisarTrasEnCurso)
    },
  }
  return {
    cliente,
    escritas,
    marcaActual: (id = ORDER_ID) => leerMarca(marcaDe(id)),
    estados: () => escritas.map((m) => m.estado),
  }
}

function siigoDoble(resultado: FacturaCreada | ErrorSiigo | Error = FACTURA) {
  const crearFactura = vi.fn(async (_cuerpo: CuerpoFacturaSiigo): Promise<FacturaCreada> => {
    await new Promise((r) => setTimeout(r, 5))
    if (resultado instanceof Error) throw resultado
    return resultado
  })
  return { cliente: { crearFactura } satisfies ClienteSiigo, crearFactura }
}

function logDoble() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  return { log: log as LoggerEmision, todo: () => JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]), espia: log }
}

/** Nonces deterministas: `n-1`, `n-2`… por orquestador. */
function contadorNonce() {
  let n = 0
  return () => `n-${++n}`
}

function montar(saleor = saleorDoble(), siigo = siigoDoble(), config: ConfigSiigo = CONFIG) {
  const orq = crearOrquestadorEmision({
    saleor: saleor.cliente,
    siigo: siigo.cliente,
    config,
    ahora: () => INSTANTE,
    nonce: contadorNonce(),
  })
  return { orq, saleor, siigo }
}

const marcaCruda = (m: MarcaFacturacion) => JSON.stringify(m)

describe('orquestar emisión — camino feliz e idempotencia', () => {
  it('sin marca: en_curso → emite → emitida con id y nombre de Siigo, 200', async () => {
    const { orq, saleor, siigo } = montar()
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'emitida' } })
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
    expect(saleor.estados()).toEqual(['en_curso', 'emitida'])
    expect(saleor.marcaActual()).toEqual({
      tipo: 'valida',
      marca: { estado: 'emitida', siigoId: 'siigo-uuid-1', nombre: 'FV-1-77', intentoEn: INSTANTE.toISOString(), intentos: 1 },
    })
  })

  it('con marca pendiente reintenta y cuenta el intento', async () => {
    const saleor = saleorDoble({ marcaInicial: marcaCruda({ estado: 'pendiente', intentos: 2 }) })
    const { orq } = montar(saleor)
    await orq.emitir(ORDER_ID, logDoble().log)
    expect(saleor.escritas[0]).toEqual({ estado: 'en_curso', intentoEn: INSTANTE.toISOString(), intentos: 3, nonce: 'n-1' })
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'emitida', intentos: 3 } })
  })

  it.each([
    ['emitida', 'ya_emitida'],
    ['en_curso', 'emision_en_curso'],
    ['revision_humana', 'requiere_revision_humana'],
    ['error', 'error_previo'],
  ] as const)('marca %s → no llama a Siigo ni escribe, 200', async (estado, motivo) => {
    const saleor = saleorDoble({ marcaInicial: marcaCruda({ estado, intentos: 1 }) })
    const { orq, siigo } = montar(saleor)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'omitida', motivo } })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
    expect(saleor.escritas).toEqual([])
  })

  it('marca ilegible → revisión humana implícita: no emite y no la pisa', async () => {
    const saleor = saleorDoble({ marcaInicial: '{roto' })
    const { orq, siigo } = montar(saleor)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r.cuerpo).toEqual({ facturacion: 'omitida', motivo: 'marca_ilegible' })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
    expect(saleor.escritas).toEqual([])
  })

  it('doble webhook secuencial → una sola factura', async () => {
    const { orq, siigo } = montar()
    const a = await orq.emitir(ORDER_ID, logDoble().log)
    const b = await orq.emitir(ORDER_ID, logDoble().log)
    expect(a.cuerpo.facturacion).toBe('emitida')
    expect(b).toEqual({ status: 200, cuerpo: { facturacion: 'omitida', motivo: 'ya_emitida' } })
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
  })

  it('carrera: dos webhooks simultáneos del mismo pedido → una sola llamada a crearFactura; el segundo, 503', async () => {
    const { orq, siigo } = montar()
    const [a, b] = await Promise.all([orq.emitir(ORDER_ID, logDoble().log), orq.emitir(ORDER_ID, logDoble().log)])
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
    expect(a.cuerpo.facturacion).toBe('emitida')
    expect(b).toEqual({ status: 503, cuerpo: { facturacion: 'en_curso', motivo: 'webhook_concurrente' } })
  })

  it('H1: reintento de Saleor durante una emisión lenta → 503; la primera acaba en no_creada → pendiente; la siguiente entrega emite', async () => {
    const saleor = saleorDoble()
    const siigo = siigoDoble()
    let soltar: (e: Error) => void = () => undefined
    siigo.crearFactura.mockImplementationOnce(() => new Promise<FacturaCreada>((_r, rechazar) => (soltar = rechazar)))
    const { orq } = montar(saleor, siigo)

    const primera = orq.emitir(ORDER_ID, logDoble().log)
    await vi.waitFor(() => expect(siigo.crearFactura).toHaveBeenCalledTimes(1))
    const { log, espia } = logDoble()
    expect(await orq.emitir(ORDER_ID, log)).toEqual({ status: 503, cuerpo: { facturacion: 'en_curso', motivo: 'webhook_concurrente' } })
    expect(espia.warn).toHaveBeenCalled()

    soltar(new ErrorSiigo('no_creada', 'crear_factura', 'límite de peticiones', 429))
    expect((await primera).status).toBe(503)
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'pendiente' } })

    expect((await orq.emitir(ORDER_ID, logDoble().log)).cuerpo.facturacion).toBe('emitida')
    expect(siigo.crearFactura).toHaveBeenCalledTimes(2)
  })

  it('M2: dos escritores sin candado común, mismo reloj y mismo intento → solo uno emite (el nonce los distingue)', async () => {
    const saleor = saleorDoble()
    const siigo = siigoDoble()
    const otro = () =>
      crearOrquestadorEmision({ saleor: saleor.cliente, siigo: siigo.cliente, config: CONFIG, ahora: () => INSTANTE })
    const [a, b] = await Promise.all([otro().emitir(ORDER_ID, logDoble().log), otro().emitir(ORDER_ID, logDoble().log)])
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
    expect([a.cuerpo.motivo ?? a.cuerpo.facturacion, b.cuerpo.motivo ?? b.cuerpo.facturacion].sort()).toEqual([
      'emitida',
      'marca_cambio_al_releer',
    ])
  })

  it('M2: la marca releída difiere SOLO en el nonce (otro escritor) → no emite', async () => {
    const otra = marcaCruda({ estado: 'en_curso', intentoEn: INSTANTE.toISOString(), intentos: 1, nonce: 'de-otro' })
    const { orq, siigo } = montar(saleorDoble({ pisarTrasEnCurso: otra }))
    expect((await orq.emitir(ORDER_ID, logDoble().log)).cuerpo.motivo).toBe('marca_cambio_al_releer')
    expect(siigo.crearFactura).not.toHaveBeenCalled()
  })

  it('las marcas finales no llevan el nonce', async () => {
    const saleor = saleorDoble()
    const { orq } = montar(saleor)
    await orq.emitir(ORDER_ID, logDoble().log)
    expect(saleor.escritas[0]).toHaveProperty('nonce', 'n-1')
    expect(saleor.escritas[1]).not.toHaveProperty('nonce')
  })

  it('el candado es por pedido: dos pedidos distintos a la vez emiten los dos', async () => {
    const { orq, siigo } = montar()
    await Promise.all([orq.emitir(ORDER_ID, logDoble().log), orq.emitir('T3JkZXI6Mg==', logDoble().log)])
    expect(siigo.crearFactura).toHaveBeenCalledTimes(2)
  })

  it('el candado se libera al terminar, también tras un fallo', async () => {
    const saleor = saleorDoble({ fallarLectura: [1] })
    const { orq, siigo } = montar(saleor)
    expect((await orq.emitir(ORDER_ID, logDoble().log)).status).toBe(503)
    expect((await orq.emitir(ORDER_ID, logDoble().log)).cuerpo.facturacion).toBe('emitida')
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
  })

  it('la marca cambió al releer (otro escritor) → no emite, 200', async () => {
    const otra = marcaCruda({ estado: 'en_curso', intentoEn: '2026-12-03T04:29:59.000Z', intentos: 1 })
    const saleor = saleorDoble({ pisarTrasEnCurso: otra })
    const { orq, siigo } = montar(saleor)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'omitida', motivo: 'marca_cambio_al_releer' } })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
  })

  it('pedido inexistente → no emite, 200', async () => {
    const { orq, siigo } = montar(saleorDoble({ pedido: null }))
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'omitida', motivo: 'pedido_no_encontrado' } })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
  })
})

describe('orquestar emisión — errores de Siigo', () => {
  it('no_creada → pendiente con código + 503; el reintento de Saleor emite', async () => {
    const saleor = saleorDoble()
    const siigo = siigoDoble(new ErrorSiigo('no_creada', 'crear_factura', 'límite de peticiones', 429))
    const { orq } = montar(saleor, siigo)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 503, cuerpo: { facturacion: 'pendiente', motivo: 'siigo:no_creada:429' } })
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'pendiente', codigo: 'siigo:no_creada:429', intentos: 1 } })

    siigo.crearFactura.mockResolvedValueOnce(FACTURA)
    const r2 = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r2.cuerpo.facturacion).toBe('emitida')
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'emitida', intentos: 2 } })
  })

  it('validacion → error con los códigos de Siigo + 200', async () => {
    const saleor = saleorDoble()
    const siigo = siigoDoble(new ErrorSiigo('validacion', 'crear_factura', 'rechazada', 400, ['invalid_reference', 'duplicated']))
    const { orq } = montar(saleor, siigo)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    const codigo = 'siigo:validacion:400:invalid_reference,duplicated'
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'error', motivo: codigo } })
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'error', codigo } })
  })

  it('ambiguo → revision_humana + 200, y un segundo webhook NO reintenta', async () => {
    const saleor = saleorDoble()
    const siigo = siigoDoble(new ErrorSiigo('ambiguo', 'crear_factura', 'timeout tras enviar la factura'))
    const { orq } = montar(saleor, siigo)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'revision_humana', motivo: 'siigo:ambiguo:sin_status' } })
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'revision_humana' } })

    const r2 = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r2).toEqual({ status: 200, cuerpo: { facturacion: 'omitida', motivo: 'requiere_revision_humana' } })
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
  })

  it('un error que no es ErrorSiigo se trata como ambiguo', async () => {
    const saleor = saleorDoble()
    const { orq } = montar(saleor, siigoDoble(new TypeError('bug')))
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r.status).toBe(200)
    expect(r.cuerpo.facturacion).toBe('revision_humana')
  })
})

describe('orquestar emisión — error de mapeo', () => {
  it.each([
    ['SKU ausente', (p: PedidoParaFacturar) => ({ ...p, lineas: [{ ...p.lineas[0]!, sku: null }] }), 'mapeo:sku_ausente'],
    ['moneda', (p: PedidoParaFacturar) => ({ ...p, moneda: 'USD' }), 'mapeo:moneda_no_soportada'],
    ['descuadre', (p: PedidoParaFacturar) => ({ ...p, total: p.total + 1000 }), 'mapeo:totales_no_cuadran'],
  ])('%s → error con el código del mapeo + 200, sin llamar a Siigo', async (_t, cambiar, codigo) => {
    const saleor = saleorDoble({ pedido: cambiar(pedidoBase()) })
    const { orq, siigo } = montar(saleor)
    const r = await orq.emitir(ORDER_ID, logDoble().log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'error', motivo: codigo } })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'error', codigo } })
  })
})

describe('orquestar emisión — fallos de Saleor', () => {
  it('falla leer el pedido → 503 sin escribir ni llamar a Siigo', async () => {
    const saleor = saleorDoble({ fallarLectura: 'siempre' })
    const { orq, siigo } = montar(saleor)
    expect(await orq.emitir(ORDER_ID, logDoble().log)).toEqual({ status: 503, cuerpo: { facturacion: 'fallo_saleor', motivo: 'leer_pedido' } })
    expect(saleor.escritas).toEqual([])
    expect(siigo.crearFactura).not.toHaveBeenCalled()
  })

  it('falla escribir en_curso → 503 sin llamar a Siigo', async () => {
    const saleor = saleorDoble({ fallarEscritura: [1] })
    const { orq, siigo } = montar(saleor)
    expect(await orq.emitir(ORDER_ID, logDoble().log)).toEqual({
      status: 503,
      cuerpo: { facturacion: 'fallo_saleor', motivo: 'escribir_en_curso' },
    })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
  })

  it('falla releer → vuelve a pendiente y 503, sin llamar a Siigo; el reintento emite', async () => {
    const saleor = saleorDoble({ fallarLectura: [2] })
    const { orq, siigo } = montar(saleor)
    expect(await orq.emitir(ORDER_ID, logDoble().log)).toEqual({ status: 503, cuerpo: { facturacion: 'fallo_saleor', motivo: 'releer' } })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
    expect(saleor.estados()).toEqual(['en_curso', 'pendiente'])
    expect((await orq.emitir(ORDER_ID, logDoble().log)).cuerpo.facturacion).toBe('emitida')
  })

  it('falla releer y también la reversión → 503; queda en_curso y el reintento no emite', async () => {
    const saleor = saleorDoble({ fallarLectura: [2], fallarEscritura: [2, 3] })
    const { orq, siigo } = montar(saleor)
    expect((await orq.emitir(ORDER_ID, logDoble().log)).status).toBe(503)
    expect((await orq.emitir(ORDER_ID, logDoble().log)).cuerpo).toEqual({ facturacion: 'omitida', motivo: 'emision_en_curso' })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
  })

  it('la marca final falla una vez → se reintenta y queda emitida', async () => {
    const saleor = saleorDoble({ fallarEscritura: [2] })
    const { orq } = montar(saleor)
    expect((await orq.emitir(ORDER_ID, logDoble().log)).status).toBe(200)
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'emitida', siigoId: 'siigo-uuid-1' } })
  })

  it('factura creada pero la marca final no se escribe → 200 (nunca 5xx), log con el id de Siigo y sin reemisión', async () => {
    const saleor = saleorDoble({ fallarEscritura: [2, 3] })
    const { orq, siigo } = montar(saleor)
    const { log, espia } = logDoble()
    const r = await orq.emitir(ORDER_ID, log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'emitida' } })
    expect(espia.error).toHaveBeenCalledWith(expect.objectContaining({ estadoMarca: 'emitida', siigoId: 'siigo-uuid-1' }), expect.any(String))
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'en_curso' } })
    expect((await orq.emitir(ORDER_ID, logDoble().log)).cuerpo.motivo).toBe('emision_en_curso')
    expect(siigo.crearFactura).toHaveBeenCalledTimes(1)
  })

  it('no_creada y la marca pendiente no se escribe → 503 igualmente (no se emitió nada)', async () => {
    const saleor = saleorDoble({ fallarEscritura: [2, 3] })
    const { orq } = montar(saleor, siigoDoble(new ErrorSiigo('no_creada', 'crear_factura', 'red', undefined)))
    expect((await orq.emitir(ORDER_ID, logDoble().log)).status).toBe(503)
  })
})

describe('orquestar emisión — SIIGO_ENVIAR_DIAN', () => {
  it.each([
    [false, { send: false }],
    [true, { send: true }],
  ])('enviarDian=%s → stamp y mail %j en el cuerpo enviado', async (enviarDian, esperado) => {
    const { orq, siigo } = montar(saleorDoble(), siigoDoble(), { ...CONFIG, enviarDian })
    await orq.emitir(ORDER_ID, logDoble().log)
    const cuerpo = siigo.crearFactura.mock.calls[0]![0]
    expect(cuerpo.stamp).toEqual(esperado)
    expect(cuerpo.mail).toEqual(esperado)
    expect(cuerpo.observations).toBe('Pedido #1001')
  })

  it('preciosIncluyenIva de la config llega al mapeo', async () => {
    const con = montar(saleorDoble(), siigoDoble(), { ...CONFIG, preciosIncluyenIva: true })
    const sin = montar(saleorDoble(), siigoDoble(), { ...CONFIG, preciosIncluyenIva: false })
    await con.orq.emitir(ORDER_ID, logDoble().log)
    await sin.orq.emitir(ORDER_ID, logDoble().log)
    const precio = (s: typeof con) => s.siigo.crearFactura.mock.calls[0]![0].items[0]!.price
    expect(precio(con)).toBeGreaterThan(precio(sin))
  })
})

describe('orquestar emisión — M1: omisiones y reintentos agotados en warn/error', () => {
  it('ya_emitida va en info, sin warn', async () => {
    const { orq } = montar(saleorDoble({ marcaInicial: marcaCruda({ estado: 'emitida', intentos: 1 }) }))
    const { log, espia } = logDoble()
    await orq.emitir(ORDER_ID, log)
    expect(espia.info).toHaveBeenCalledWith(expect.objectContaining({ motivo: 'ya_emitida' }), expect.any(String))
    expect(espia.warn).not.toHaveBeenCalled()
  })

  it.each([
    ['emision_en_curso', { marcaInicial: marcaCruda({ estado: 'en_curso', intentos: 1 }) }],
    ['requiere_revision_humana', { marcaInicial: marcaCruda({ estado: 'revision_humana', intentos: 1 }) }],
    ['error_previo', { marcaInicial: marcaCruda({ estado: 'error', intentos: 1 }) }],
    ['marca_ilegible', { marcaInicial: '{roto' }],
    ['marca_cambio_al_releer', { pisarTrasEnCurso: marcaCruda({ estado: 'en_curso', intentos: 9 }) }],
  ] as const)('%s → warn', async (motivo, opciones) => {
    const { orq } = montar(saleorDoble({ ...opciones }))
    const { log, espia } = logDoble()
    await orq.emitir(ORDER_ID, log)
    expect(espia.warn).toHaveBeenCalledWith(expect.objectContaining({ motivo }), expect.any(String))
  })

  it(`no_creada en el intento ${INTENTOS_SALEOR} (1 + 5 reintentos) → error «reintentos agotados» con orderId`, async () => {
    const saleor = saleorDoble({ marcaInicial: marcaCruda({ estado: 'pendiente', intentos: INTENTOS_SALEOR - 1 }) })
    const { orq } = montar(saleor, siigoDoble(new ErrorSiigo('no_creada', 'crear_factura', 'límite', 429)))
    const { log, espia } = logDoble()
    expect((await orq.emitir(ORDER_ID, log)).status).toBe(503)
    expect(espia.error).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: ORDER_ID, intentos: INTENTOS_SALEOR }),
      expect.stringMatching(/^Reintentos agotados/),
    )
  })

  it('no_creada antes de agotar reintentos → sin error «reintentos agotados»', async () => {
    const { orq } = montar(saleorDoble(), siigoDoble(new ErrorSiigo('no_creada', 'crear_factura', 'límite', 429)))
    const { log, espia } = logDoble()
    await orq.emitir(ORDER_ID, log)
    expect(espia.error).not.toHaveBeenCalled()
  })
})

describe('orquestar emisión — logs sin datos personales', () => {
  it.each([
    ['feliz', () => siigoDoble()],
    ['validacion', () => siigoDoble(new ErrorSiigo('validacion', 'crear_factura', 'rechazada', 400, ['x']))],
    ['ambiguo', () => siigoDoble(new ErrorSiigo('ambiguo', 'crear_factura', 'timeout tras enviar la factura'))],
  ])('%s: ni documento, ni nombre de producto, ni cuerpo de la factura', async (_t, siigo) => {
    const pedido = pedidoBase()
    const { orq } = montar(saleorDoble({ pedido, fallarEscritura: [2, 3] }), siigo())
    const { log, todo } = logDoble()
    await orq.emitir(ORDER_ID, log)
    const salida = todo()
    expect(salida).not.toContain('1020304050')
    expect(salida).not.toContain(pedido.lineas[0]!.nombre)
    expect(salida).not.toContain('items')
    expect(salida).not.toContain('FV-1-77')
  })
})

describe('orquestar emisión — documento del cliente (B-3204)', () => {
  const NIT_INVALIDO = '900123456'
  const conDocumento = (documentoCrudo: string) => ({ ...pedidoBase(), cliente: { documentoCrudo } })

  it('NIT con DV inválido: error mapeo:documento_invalido, sin Siigo y sin el número en ningún log', async () => {
    const saleor = saleorDoble({ pedido: conDocumento(JSON.stringify({ tipo: 'NIT', numero: NIT_INVALIDO, dv: '1' })) })
    const { orq, siigo } = montar(saleor)
    const { log, todo } = logDoble()
    const r = await orq.emitir(ORDER_ID, log)
    expect(r).toEqual({ status: 200, cuerpo: { facturacion: 'error', motivo: 'mapeo:documento_invalido' } })
    expect(siigo.crearFactura).not.toHaveBeenCalled()
    expect(saleor.marcaActual()).toMatchObject({ marca: { estado: 'error', codigo: 'mapeo:documento_invalido' } })
    expect(todo()).not.toContain(NIT_INVALIDO)
    expect(JSON.stringify(saleor.escritas)).not.toContain(NIT_INVALIDO)
  })

  it('documento válido: factura a su nombre y el número no aparece en los logs', async () => {
    const saleor = saleorDoble({ pedido: conDocumento(JSON.stringify({ tipo: 'NIT', numero: NIT_INVALIDO, dv: '8' })) })
    const { orq, siigo } = montar(saleor)
    const { log, todo } = logDoble()
    const r = await orq.emitir(ORDER_ID, log)
    expect(r.cuerpo.facturacion).toBe('emitida')
    expect(siigo.crearFactura.mock.calls[0]![0].customer).toEqual({ identification: NIT_INVALIDO, branch_office: 0 })
    expect(todo()).not.toContain(NIT_INVALIDO)
  })
})
