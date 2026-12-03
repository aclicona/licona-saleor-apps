import { describe, expect, it, vi } from 'vitest'
import type { FacturaListada } from '../providers/siigo/cliente.js'
import { ErrorSiigo, crearClienteSiigo } from '../providers/siigo/cliente.js'
import type { PedidoParaFacturar } from '../providers/siigo/mapear-factura.js'
import { leerMarca, type MarcaFacturacion } from './idempotencia.js'
import type { LoggerEmision, OrquestadorEmision, ResultadoEmision } from './orquestar-emision.js'
import {
  UMBRAL_POR_DEFECTO_MIN,
  VENTANA_POR_DEFECTO_DIAS,
  coincideObservacion,
  formatearInforme,
  parsearArgumentos,
  reconciliar,
  seleccionarCandidatos,
  type DependenciasReconciliar,
  type OpcionesReconciliar,
} from './reconciliar.js'
import { crearClienteSaleor, type PedidoConMarca } from './saleor-client.js'

const AHORA = new Date('2026-12-03T12:00:00Z')
const HORA = 60 * 60 * 1000
const marca = (m: MarcaFacturacion) => JSON.stringify(m)
const haceHoras = (h: number) => new Date(AHORA.getTime() - h * HORA).toISOString()

function pedido(numero: number, marcaCruda: string | null, creado = '2026-12-01T10:00:00Z'): PedidoConMarca {
  return { id: `id-${numero}`, numero: String(numero), creado, marcaCruda }
}

const factura = (n: number, numeroPedido: number): FacturaListada => ({
  id: `uuid-${n}`,
  nombre: `FV-1-${n}`,
  observaciones: `Pedido #${numeroPedido}`,
})

const EN_CURSO_VIEJA = marca({ estado: 'en_curso', intentos: 1, intentoEn: haceHoras(5), nonce: 'n' })
const EN_CURSO_RECIENTE = marca({ estado: 'en_curso', intentos: 1, intentoEn: haceHoras(0.1), nonce: 'n' })
const PENDIENTE = marca({ estado: 'pendiente', intentos: 6, intentoEn: haceHoras(3), codigo: 'siigo:no_creada:429' })
const REVISION = marca({ estado: 'revision_humana', intentos: 1, intentoEn: haceHoras(2), codigo: 'siigo:ambiguo:502' })

/** Pedido ya facturado: su factura en Siigo es el control que valida la búsqueda. */
const CONTROL = pedido(900, marca({ estado: 'emitida', intentos: 1, siigoId: 'uuid-50', nombre: 'FV-1-50' }), '2026-11-28T10:00:00Z')
const FACTURA_CONTROL = factura(50, 900)

/** Saleor en memoria: marcas por id de pedido. */
function saleorDoble(pedidos: PedidoConMarca[], opciones: { pisarAlReleer?: string } = {}) {
  const marcas = new Map(pedidos.map((p) => [p.id, p.marcaCruda]))
  const escritas: Array<{ id: string; marca: MarcaFacturacion }> = []
  const cliente: DependenciasReconciliar['saleor'] = {
    listarPedidosPagados: vi.fn(() => Promise.resolve(pedidos)),
    leerPedido: vi.fn(async (id: string) => {
      await Promise.resolve()
      const marcaCruda = opciones.pisarAlReleer ?? marcas.get(id) ?? null
      return { id, pedido: {} as PedidoParaFacturar, marcaCruda }
    }),
    escribirMarca: vi.fn(async (id: string, m: MarcaFacturacion) => {
      await Promise.resolve()
      escritas.push({ id, marca: m })
      marcas.set(id, JSON.stringify(m))
    }),
  }
  return { cliente, escritas, marcaDe: (id: string) => leerMarca(marcas.get(id) ?? null) }
}

function deps(
  pedidos: PedidoConMarca[],
  facturas: FacturaListada[] | Error,
  extra: { pisarAlReleer?: string; resultado?: ResultadoEmision; sinControl?: boolean } = {},
) {
  // Por defecto hay un pedido ya facturado cuya factura aparece en Siigo: la búsqueda queda verificada.
  const todos = extra.sinControl ? pedidos : [CONTROL, ...pedidos]
  if (!extra.sinControl && !(facturas instanceof Error)) facturas = [FACTURA_CONTROL, ...facturas]
  const saleor = saleorDoble(todos, extra)
  const orden: string[] = []
  const listarFacturas = vi.fn(async () => {
    await Promise.resolve()
    orden.push('buscar')
    if (facturas instanceof Error) throw facturas
    return facturas
  })
  const emitir = vi.fn(async (): Promise<ResultadoEmision> => {
    await Promise.resolve()
    orden.push('emitir')
    return extra.resultado ?? { status: 200, cuerpo: { facturacion: 'emitida' } }
  })
  const crearOrquestador = vi.fn((): OrquestadorEmision => ({ emitir }))
  const log: LoggerEmision = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const d: DependenciasReconciliar = { saleor: saleor.cliente, siigo: { listarFacturas }, crearOrquestador, log, ahora: () => AHORA }
  return { d, saleor, listarFacturas, emitir, crearOrquestador, orden }
}

const opciones = (confirmar: string[] = [], servicioDetenido = true): OpcionesReconciliar => ({
  desde: new Date('2026-11-01T00:00:00Z'),
  umbralMs: UMBRAL_POR_DEFECTO_MIN * 60 * 1000,
  confirmar: new Set(confirmar),
  servicioDetenido,
})

describe('seleccionarCandidatos', () => {
  it('toma en_curso viejo, pendiente, revision_humana e ilegible; descarta emitida, error y sin marca', () => {
    const pedidos = [
      pedido(1, null),
      pedido(2, marca({ estado: 'emitida', intentos: 1, siigoId: 'x' })),
      pedido(3, marca({ estado: 'error', intentos: 1 })),
      pedido(4, EN_CURSO_VIEJA),
      pedido(5, PENDIENTE),
      pedido(6, REVISION),
      pedido(7, '{roto'),
      pedido(8, EN_CURSO_RECIENTE),
    ]
    const c = seleccionarCandidatos(pedidos, AHORA, HORA)
    expect(c.map((x) => [x.numero, x.estado, x.reciente])).toEqual([
      ['4', 'en_curso', false],
      ['5', 'pendiente', false],
      ['6', 'revision_humana', false],
      ['7', 'ilegible', false],
      ['8', 'en_curso', true],
    ])
  })

  it('en_curso sin intentoEn (marca vieja) no cuenta como reciente', () => {
    const c = seleccionarCandidatos([pedido(1, marca({ estado: 'en_curso', intentos: 1 }))], AHORA, HORA)
    expect(c[0].reciente).toBe(false)
  })

  it('revision_humana dentro del umbral es reciente (Siigo puede seguir procesando la factura)', () => {
    const r = marca({ estado: 'revision_humana', intentos: 1, intentoEn: haceHoras(0.05) })
    expect(seleccionarCandidatos([pedido(1, r)], AHORA, HORA)[0].reciente).toBe(true)
  })

  it('pendiente dentro del umbral es reciente (Saleor puede seguir reintentando)', () => {
    const p = marca({ estado: 'pendiente', intentos: 1, intentoEn: haceHoras(0.2) })
    expect(seleccionarCandidatos([pedido(1, p)], AHORA, HORA)[0].reciente).toBe(true)
  })
})

describe('coincideObservacion', () => {
  it.each([
    ['Pedido #12', '12', true],
    ['Pedido #12 - entrega en tienda', '12', true],
    ['  Pedido #12', '12', true],
    ['Pedido #123', '12', false],
    ['Pedido #112', '12', false],
    ['Pedido 12', '12', false],
    [undefined, '12', false],
  ])('%s vs %s → %s', (obs, numero, esperado) => {
    expect(coincideObservacion(obs, numero)).toBe(esperado)
  })
})

describe('reconciliar: dry-run (sin --confirmar)', () => {
  it('propone acciones y no escribe ni reemite nada', async () => {
    const pedidos = [pedido(4, EN_CURSO_VIEJA), pedido(5, PENDIENTE), pedido(6, REVISION)]
    const { d, saleor, emitir, crearOrquestador } = deps(pedidos, [factura(1, 4), factura(2, 6), factura(3, 6)])
    const informe = await reconciliar(d, opciones())
    expect(informe.planes.map((p) => [p.candidato.numero, p.accion, p.motivo])).toEqual([
      ['4', 'marcar_emitida', 'factura_encontrada'],
      ['5', 'reemitir', 'sin_factura_en_siigo'],
      ['6', 'ninguna', 'varias_facturas_en_siigo'],
    ])
    expect(informe.planes.every((p) => p.ejecucion === undefined)).toBe(true)
    expect(saleor.escritas).toEqual([])
    expect(emitir).not.toHaveBeenCalled()
    expect(crearOrquestador).not.toHaveBeenCalled()
  })

  it('busca en Siigo desde la creación del pedido más antiguo menos un día', async () => {
    const pedidos = [pedido(4, EN_CURSO_VIEJA, '2026-11-20T03:00:00Z'), pedido(5, PENDIENTE, '2026-11-25T10:00:00Z')]
    const { d, listarFacturas } = deps(pedidos, [])
    await reconciliar(d, opciones())
    expect(listarFacturas).toHaveBeenCalledWith({ creadoDesde: '2026-11-19' })
  })

  it('sin candidatos que buscar no consulta Siigo', async () => {
    const { d, listarFacturas } = deps([pedido(1, null), pedido(8, EN_CURSO_RECIENTE)], [])
    const informe = await reconciliar(d, opciones())
    expect(listarFacturas).not.toHaveBeenCalled()
    expect(informe.planes.map((p) => [p.accion, p.motivo])).toEqual([['ninguna', 'reciente']])
  })

  it('pasa el rango de fechas a Saleor', async () => {
    const { d, saleor } = deps([], [])
    await reconciliar(d, opciones())
    expect(saleor.cliente.listarPedidosPagados).toHaveBeenCalledWith(new Date('2026-11-01T00:00:00Z'))
  })
})

describe('reconciliar: búsqueda fallida', () => {
  it('no hace nada aunque haya confirmación: sin búsqueda no hay reemisión', async () => {
    const pedidos = [pedido(6, REVISION)]
    const { d, saleor, emitir } = deps(pedidos, new ErrorSiigo('ambiguo', 'consulta', 'timeout'))
    const informe = await reconciliar(d, opciones(['6']))
    expect(informe.errorBusqueda).toContain('timeout')
    expect(informe.planes.map((p) => [p.accion, p.motivo])).toEqual([['ninguna', 'busqueda_fallida']])
    expect(saleor.escritas).toEqual([])
    expect(emitir).not.toHaveBeenCalled()
  })
})

describe('reconciliar: verificación de la búsqueda con facturas de control', () => {
  it('sin pedidos ya facturados que sirvan de control → no se propone reemitir; marcar emitida sí', async () => {
    const { d } = deps([pedido(4, EN_CURSO_VIEJA), pedido(5, PENDIENTE)], [factura(9, 4)], { sinControl: true })
    const informe = await reconciliar(d, opciones(['5']))
    expect(informe.verificacion).toBe('sin_control')
    expect(informe.planes.map((p) => [p.candidato.numero, p.accion, p.motivo])).toEqual([
      ['4', 'marcar_emitida', 'factura_encontrada'],
      ['5', 'ninguna', 'busqueda_no_verificada'],
    ])
  })

  it('la factura de control no aparece con su observación (p. ej. el listado no trae observations) → no se reemite', async () => {
    const sinObservacion: FacturaListada = { id: 'uuid-50', nombre: 'FV-1-50' }
    const { d, emitir } = deps([CONTROL, pedido(5, PENDIENTE)], [sinObservacion], { sinControl: true })
    const informe = await reconciliar(d, opciones(['5']))
    expect(informe.verificacion).toBe('control_fallido')
    expect(informe.planes[0].motivo).toBe('busqueda_no_verificada')
    expect(emitir).not.toHaveBeenCalled()
  })

  it('la ventana de búsqueda cubre también los pedidos de control', async () => {
    const { d, listarFacturas } = deps([pedido(5, PENDIENTE, '2026-12-01T10:00:00Z')], [])
    const informe = await reconciliar(d, opciones())
    expect(listarFacturas).toHaveBeenCalledWith({ creadoDesde: '2026-11-27' })
    expect(informe.verificacion).toBe('verificada')
  })
})

describe('reconciliar: con --confirmar', () => {
  it('factura encontrada → escribe emitida con id y nombre de Siigo, conservando intentos', async () => {
    const { d, saleor, emitir } = deps([pedido(4, EN_CURSO_VIEJA)], [factura(9, 4)])
    const informe = await reconciliar(d, opciones(['4']))
    expect(saleor.escritas).toEqual([
      {
        id: 'id-4',
        marca: {
          estado: 'emitida',
          siigoId: 'uuid-9',
          nombre: 'FV-1-9',
          intentos: 1,
          intentoEn: haceHoras(5),
          codigo: 'reconciliador:factura_encontrada',
        },
      },
    ])
    expect(informe.planes[0].ejecucion).toBe('marca_emitida_escrita')
    expect(emitir).not.toHaveBeenCalled()
  })

  it('si la marca cambió desde el listado, no escribe nada', async () => {
    const { d, saleor } = deps([pedido(4, EN_CURSO_VIEJA)], [factura(9, 4)], { pisarAlReleer: marca({ estado: 'emitida', intentos: 2, siigoId: 'otro' }) })
    const informe = await reconciliar(d, opciones(['4']))
    expect(saleor.escritas).toEqual([])
    expect(informe.planes[0].ejecucion).toBe('marca_cambio')
  })

  it('revision_humana sin factura en Siigo → busca PRIMERO, deja pendiente y reemite con la orquestación existente', async () => {
    const { d, saleor, emitir, orden } = deps([pedido(6, REVISION)], [factura(1, 99)])
    const informe = await reconciliar(d, opciones(['6']))
    expect(orden).toEqual(['buscar', 'emitir'])
    expect(saleor.escritas).toEqual([
      {
        id: 'id-6',
        marca: { estado: 'pendiente', intentos: 1, intentoEn: AHORA.toISOString(), codigo: 'reconciliador:reemision_confirmada' },
      },
    ])
    expect(emitir).toHaveBeenCalledWith('id-6', d.log)
    expect(informe.planes[0].ejecucion).toBe('reemision:emitida:200')
  })

  it('marca ilegible confirmada sin factura → pendiente con intentos 0 y reemite', async () => {
    const { d, saleor, emitir } = deps([pedido(7, '{roto')], [])
    await reconciliar(d, opciones(['7']))
    expect(saleor.escritas[0].marca).toMatchObject({ estado: 'pendiente', intentos: 0 })
    expect(emitir).toHaveBeenCalledTimes(1)
  })

  it('reemisión que no acaba emitida se informa con su estado', async () => {
    const resultado: ResultadoEmision = { status: 200, cuerpo: { facturacion: 'revision_humana', motivo: 'siigo:ambiguo:502' } }
    const { d } = deps([pedido(5, PENDIENTE)], [], { resultado })
    const informe = await reconciliar(d, opciones(['5']))
    expect(informe.planes[0].ejecucion).toBe('reemision:revision_humana:200')
  })

  it('reemitir sin --servicio-detenido no toca nada', async () => {
    const { d, saleor, emitir } = deps([pedido(6, REVISION)], [])
    const informe = await reconciliar(d, opciones(['6'], false))
    expect(informe.planes[0].ejecucion).toBe('requiere_servicio_detenido')
    expect(saleor.escritas).toEqual([])
    expect(emitir).not.toHaveBeenCalled()
  })

  it('marcar emitida no exige --servicio-detenido (no puede crear facturas)', async () => {
    const { d } = deps([pedido(4, EN_CURSO_VIEJA)], [factura(9, 4)])
    expect((await reconciliar(d, opciones(['4'], false))).planes[0].ejecucion).toBe('marca_emitida_escrita')
  })

  it('solo actúa sobre los pedidos confirmados', async () => {
    const { d, saleor, emitir } = deps([pedido(5, PENDIENTE), pedido(6, REVISION)], [])
    const informe = await reconciliar(d, opciones(['5']))
    expect(emitir).toHaveBeenCalledTimes(1)
    expect(saleor.escritas.map((e) => e.id)).toEqual(['id-5'])
    expect(informe.planes[1].ejecucion).toBeUndefined()
  })

  it('varias facturas o pedido reciente: no se ejecuta aunque se confirme', async () => {
    const { d, saleor, emitir } = deps([pedido(6, REVISION), pedido(8, EN_CURSO_RECIENTE)], [factura(1, 6), factura(2, 6)])
    const informe = await reconciliar(d, opciones(['6', '8']))
    expect(saleor.escritas).toEqual([])
    expect(emitir).not.toHaveBeenCalled()
    expect(informe.planes.map((p) => p.ejecucion)).toEqual(['no_ejecutable', 'no_ejecutable'])
  })

  it('confirmación de un pedido que no es candidato → se informa, no se toca', async () => {
    const { d, saleor } = deps([pedido(1, null)], [])
    const informe = await reconciliar(d, opciones(['1', '77']))
    expect(informe.confirmacionesSinCandidato).toEqual(['1', '77'])
    expect(saleor.escritas).toEqual([])
  })

  it('un fallo al ejecutar un pedido se informa y no frena a los demás', async () => {
    const { d, saleor } = deps([pedido(4, EN_CURSO_VIEJA), pedido(5, PENDIENTE)], [factura(9, 4)])
    vi.mocked(saleor.cliente.escribirMarca).mockRejectedValueOnce(new Error('boom'))
    const informe = await reconciliar(d, opciones(['4', '5']))
    expect(informe.planes.map((p) => p.ejecucion)).toEqual(['fallo:Error', 'reemision:emitida:200'])
  })
})

describe('formatearInforme', () => {
  it('dry-run: una línea por pedido y la pista de --confirmar, sin observaciones de Siigo', async () => {
    const { d } = deps([pedido(4, EN_CURSO_VIEJA), pedido(5, PENDIENTE)], [factura(9, 4)])
    const texto = formatearInforme(await reconciliar(d, opciones())).join('\n')
    expect(texto).toContain('#4')
    expect(texto).toContain('marcar_emitida')
    expect(texto).toContain('FV-1-9')
    expect(texto).toContain('--confirmar')
    expect(texto).not.toContain('Pedido #4')
  })

  it('una confirmación no ejecutable no cuenta como cambio', async () => {
    const { d } = deps([pedido(6, REVISION)], [factura(1, 6), factura(2, 6)])
    const texto = formatearInforme(await reconciliar(d, opciones(['6']))).join('\n')
    expect(texto).toContain('NO EJECUTADO: no_ejecutable')
    expect(texto).toContain('No se cambió nada')
  })

  it('sin candidatos lo dice', async () => {
    const { d } = deps([], [])
    expect(formatearInforme(await reconciliar(d, opciones())).join('\n')).toContain('Sin pedidos')
  })
})

describe('parsearArgumentos', () => {
  it('por defecto: dry-run, umbral y ventana por defecto', () => {
    const o = parsearArgumentos([], AHORA)
    expect(o.confirmar.size).toBe(0)
    expect(o.umbralMs).toBe(UMBRAL_POR_DEFECTO_MIN * 60 * 1000)
    expect(o.desde.getTime()).toBe(AHORA.getTime() - VENTANA_POR_DEFECTO_DIAS * 24 * HORA)
    expect(o.servicioDetenido).toBe(false)
  })

  it('--servicio-detenido', () => {
    expect(parsearArgumentos(['--servicio-detenido'], AHORA).servicioDetenido).toBe(true)
  })

  it('lee --confirmar (repetible, sin #), --umbral-min y --desde', () => {
    const o = parsearArgumentos(['--confirmar', '12', '--confirmar', '#13', '--umbral-min', '30', '--desde', '2026-11-15'], AHORA)
    expect([...o.confirmar]).toEqual(['12', '13'])
    expect(o.umbralMs).toBe(30 * 60 * 1000)
    expect(o.desde.toISOString()).toBe('2026-11-15T00:00:00.000Z')
  })

  it.each([
    [['--umbral-min', '0']],
    [['--umbral-min', 'abc']],
    [['--desde', '15/11/2026']],
    [['--confirmar', 'abc']],
    [['--otra']],
  ])('rechaza %j', (argv) => {
    expect(() => parsearArgumentos(argv, AHORA)).toThrow()
  })
})

describe('reconciliar con los clientes reales y fetch falso (integración)', () => {
  it('dry-run de punta a punta: Saleor lista, Siigo busca, nada se escribe', async () => {
    const json = (c: unknown) => new Response(JSON.stringify(c), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const llamadas: string[] = []
    const fetchFalso = (async (url: string | URL | Request, init?: RequestInit) => {
      await Promise.resolve()
      const u = String(url)
      llamadas.push(`${init?.method ?? 'GET'} ${u}`)
      if (u.startsWith('https://saleor.test')) {
        const nodos = [CONTROL, pedido(4, EN_CURSO_VIEJA), pedido(6, REVISION)].map((p) => ({
          node: { id: p.id, number: p.numero, created: p.creado, marca: p.marcaCruda },
        }))
        return json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, edges: nodos } } })
      }
      if (u.endsWith('/auth')) return json({ access_token: 'tok' })
      return json({
        pagination: { page: 1, page_size: 100, total_results: 2 },
        results: [
          { id: 'uuid-50', name: 'FV-1-50', observations: 'Pedido #900' },
          { id: 'uuid-9', name: 'FV-1-9', observations: 'Pedido #4' },
        ],
      })
    }) as typeof fetch
    const saleor = crearClienteSaleor({ apiUrl: 'https://saleor.test/graphql/', token: 't', fetch: fetchFalso })
    const siigo = crearClienteSiigo({ apiUrl: 'https://siigo.test', username: 'u', accessKey: 'k', partnerId: 'p' }, { fetch: fetchFalso })
    const crearOrquestador = vi.fn()
    const log: LoggerEmision = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const informe = await reconciliar({ saleor, siigo, crearOrquestador, log, ahora: () => AHORA }, opciones())
    expect(informe.planes.map((p) => [p.candidato.numero, p.accion])).toEqual([
      ['4', 'marcar_emitida'],
      ['6', 'reemitir'],
    ])
    expect(llamadas).toEqual([
      'POST https://saleor.test/graphql/',
      'POST https://siigo.test/auth',
      'GET https://siigo.test/v1/invoices?created_start=2026-11-27&page=1&page_size=100',
    ])
    expect(crearOrquestador).not.toHaveBeenCalled()
  })
})
