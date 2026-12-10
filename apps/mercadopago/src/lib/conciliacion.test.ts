// B-430 parte 5 (B-2822): conciliación Saleor → Mercado Pago. Dobles en memoria de Saleor y de Mercado Pago: sin red.
import { describe, expect, it, vi } from 'vitest'
import {
  MARGEN_CIERRE_MS,
  MARGEN_REEMBOLSO_MS,
  MAX_POR_CORRIDA,
  MENSAJE_PREFERENCIA_VENCIDA,
  MENSAJE_REEMBOLSO_NO_REGISTRADO,
  conciliarMercadoPago,
  gruposConDobleCobro,
  nuevaMemoriaConciliacion,
  type DependenciasConciliacion,
  type MemoriaConciliacion,
} from './conciliacion.js'
import { referenciaParaMercadoPago } from './referencia.js'
import type { EventoConFecha, ListadoConciliacion, TransaccionConciliable } from './saleor-client.js'
import { MercadoPagoBusquedaIncompleta, MercadoPagoHttpError, MercadoPagoRespuestaInvalida } from '../mercadopago/error.js'
import { EXPIRACION_PREFERENCIA_MS } from '../webhooks/transaction-initialize.js'

const APP_ID = 'QXBwOjE='
const AHORA = new Date('2026-12-03T12:00:00.000Z')
const hace = (ms: number) => new Date(AHORA.getTime() - ms).toISOString()
const VENCIDA = EXPIRACION_PREFERENCIA_MS + MARGEN_CIERRE_MS + 60_000
const txId = (n: number) => Buffer.from(`TransactionItem:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`).toString('base64')
const TX = txId(1)
const REF = referenciaParaMercadoPago(TX)

const ev = (type: string, extra: Partial<EventoConFecha> = {}): EventoConFecha => ({
  type,
  pspReference: 'pref-1',
  createdAt: hace(VENCIDA),
  amount: 120000,
  currency: 'COP',
  createdBy: { __typename: 'App', id: APP_ID },
  ...extra,
})
const abierta = (extra: Partial<TransaccionConciliable> = {}): TransaccionConciliable => ({
  id: TX,
  pspReference: 'pref-1',
  createdAt: hace(VENCIDA),
  createdBy: { __typename: 'App', id: APP_ID },
  chargedAmount: 0,
  refundPendingAmount: 0,
  events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED')],
  ...extra,
})
const pago = (id: number, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  status,
  external_reference: REF,
  transaction_amount: 120000,
  currency_id: 'COP',
  ...extra,
})

interface Escenario {
  abiertas?: TransaccionConciliable[] | Error
  conReembolso?: TransaccionConciliable[] | Error
  appId?: string | null
  pagos?: (ref: string) => unknown[] | Promise<unknown[]>
  reembolsos?: (idPago: string) => unknown[] | Promise<unknown[]>
  reporte?: () => Promise<{ alreadyProcessed: boolean; errors: Array<{ field: string | null; message: string | null; code: string }> }>
  memoria?: MemoriaConciliacion
  ahora?: () => Date
}

function montar(e: Escenario = {}) {
  const listado = (v: TransaccionConciliable[] | Error | undefined) => (): Promise<ListadoConciliacion> =>
    v instanceof Error ? Promise.reject(v) : Promise.resolve({ ...(e.appId === null ? {} : { appId: e.appId ?? APP_ID }), transacciones: v ?? [] })
  const saleor = {
    obtenerEventosTransaccion: vi.fn(),
    listarTransaccionesAbiertas: vi.fn(listado(e.abiertas)),
    listarTransaccionesConReembolso: vi.fn(listado(e.conReembolso)),
    reportarEvento: vi.fn(e.reporte ?? (() => Promise.resolve({ alreadyProcessed: false, errors: [] }))),
  }
  const mercadopago = {
    buscarPagosPorReferencia: vi.fn((ref: string) => Promise.resolve((e.pagos ?? (() => []))(ref))),
    listarReembolsos: vi.fn((id: string) => Promise.resolve((e.reembolsos ?? (() => []))(id))),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }
  const deps = { saleor, mercadopago, ahora: e.ahora ?? (() => AHORA), log, ...(e.memoria ? { memoria: e.memoria } : {}) } as unknown as DependenciasConciliacion
  return { deps, saleor, mercadopago, log, correr: () => conciliarMercadoPago(deps) }
}

describe('cobros: transacciones abiertas (CHARGE_ACTION_REQUIRED sin resultado final)', () => {
  it('pago aprobado que la notificación no entregó → CHARGE_SUCCESS con el id del pago y el importe pedido', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(555, 'approved')] })
    const r = await m.correr()
    expect(m.mercadopago.buscarPagosPorReferencia).toHaveBeenCalledWith(REF)
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith({
      transactionId: TX,
      type: 'CHARGE_SUCCESS',
      amount: 120000,
      pspReference: '555',
      message: expect.stringMatching(/approved/),
      availableActions: ['REFUND'],
    })
    expect(r.cobros).toMatchObject({ candidatas: 1, recuperadas: 1 })
  })

  it('preferencia vencida sin pagos → CHARGE_FAILURE con el psp de la preferencia', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(1, 'rejected'), pago(2, 'cancelled')] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith({
      transactionId: TX,
      type: 'CHARGE_FAILURE',
      amount: 120000,
      pspReference: 'pref-1',
      message: MENSAJE_PREFERENCIA_VENCIDA,
      availableActions: [],
    })
    expect(r.cobros).toMatchObject({ cerradas: 1 })
  })

  it('sin psp en la transacción → CHARGE_FAILURE con psp sintético estable', async () => {
    const m = montar({ abiertas: [abierta({ pspReference: '', events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED', { pspReference: null })] })] })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHARGE_FAILURE', pspReference: `sin-cobro:${REF}` }))
  })

  it('preferencia aún vigente (inicio + 30 min + margen no cumplido) → no se cierra', async () => {
    const reciente = EXPIRACION_PREFERENCIA_MS + MARGEN_CIERRE_MS - 60_000
    const m = montar({
      abiertas: [abierta({ createdAt: hace(reciente), events: [ev('CHARGE_REQUEST', { pspReference: null, createdAt: hace(reciente) }), ev('CHARGE_ACTION_REQUIRED', { createdAt: hace(reciente) })] })],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ vigentes: 1 })
  })

  it('la vigencia cuenta desde el PRIMER CHARGE_ACTION_REQUIRED (los de process posteriores no la alargan)', async () => {
    const m = montar({ abiertas: [abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), ev('CHARGE_ACTION_REQUIRED', { createdAt: hace(60_000) })] })] })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHARGE_FAILURE' }))
  })

  it.each(['pending', 'in_process', 'authorized'])('pago %s (p. ej. efectivo sin pagar) → no se cierra aunque la preferencia venció', async (status) => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(1, status)] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ enCurso: 1 })
  })

  it.each(['in_mediation', 'charged_back', 'refunded', 'estado_nuevo'])('pago %s sin aprobado → revisión humana, no se cierra', async (status) => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(1, status)] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ revisionHumana: 1 })
    expect(m.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('aprobado con otro importe o moneda → revisión humana, ni éxito ni cierre', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(1, 'approved', { transaction_amount: 99000 })] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ revisionHumana: 1 })
  })

  it('dos aprobados → se reporta el más reciente y queda revisión humana (posible doble cobro)', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(9, 'approved'), pago(8, 'approved')] })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHARGE_SUCCESS', pspReference: '9' }))
    expect(m.log.fatal).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('la búsqueda en Mercado Pago falla → no se cierra (la próxima corrida reintenta)', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => Promise.reject(new MercadoPagoHttpError('x', 503)) })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ sinComprobar: 1 })
  })

  it('búsqueda con más de una página → revisión humana, no reintento infinito disfrazado (por clase, no por texto)', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => Promise.reject(new MercadoPagoBusquedaIncompleta('texto cualquiera')) })
    const r = await m.correr()
    expect(r.cobros).toMatchObject({ revisionHumana: 1, sinComprobar: 0 })
  })

  it.each([
    ['de la App de wompi', { __typename: 'App', id: 'QXBwOjI=' }],
    ['sin autor (lo crea Saleor)', null],
  ])('B-3068: un CHARGE_FAILURE sin psp %s no la saca de la conciliación', async (_t, createdBy) => {
    const m = montar({
      abiertas: [abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), ev('CHARGE_FAILURE', { pspReference: null, createdBy })] })],
      pagos: () => [pago(555, 'approved')],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHARGE_SUCCESS', pspReference: '555' }))
    expect(r.cobros).toMatchObject({ candidatas: 1, recuperadas: 1 })
  })

  it.each([
    ['sin psp pero de esta App', ev('CHARGE_FAILURE', { pspReference: null })],
    ['de otra App pero con psp', ev('CHARGE_FAILURE', { createdBy: { __typename: 'App', id: 'QXBwOjI=' } })],
  ])('B-3068: un CHARGE_FAILURE %s sigue siendo resultado final', async (_t, fallo) => {
    const m = montar({
      abiertas: [abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), fallo] })],
      pagos: () => [pago(555, 'approved')],
    })
    await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
  })

  it.each([
    ['de otra App (wompi)', abierta({ createdBy: { __typename: 'App', id: 'QXBwOjI=' } })],
    ['ya cobrada', abierta({ chargedAmount: 120000 })],
    ['con CHARGE_SUCCESS', abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), ev('CHARGE_SUCCESS', { pspReference: '5' })] })],
    ['ya cerrada con CHARGE_FAILURE', abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), ev('CHARGE_FAILURE')] })],
    ['con id que no es de TransactionItem', abierta({ id: 'no-es-un-id' })],
  ])('%s → no es candidata, no consulta a Mercado Pago', async (_caso, t) => {
    const m = montar({ abiertas: [t] })
    await m.correr()
    expect(m.mercadopago.buscarPagosPorReferencia).not.toHaveBeenCalled()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
  })

  it('sin el id de la App en Saleor → no toca nada', async () => {
    const m = montar({ abiertas: [abierta()], appId: null })
    await m.correr()
    expect(m.mercadopago.buscarPagosPorReferencia).not.toHaveBeenCalled()
  })

  it('importe pedido ambiguo (dos CHARGE_REQUEST distintos) → revisión humana', async () => {
    const m = montar({ abiertas: [abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_REQUEST', { pspReference: null, amount: 5 }), ev('CHARGE_ACTION_REQUIRED')] })] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ revisionHumana: 1 })
  })

  it('M1: pago aprobado sobre una transacción ANULADA (CANCEL_SUCCESS) → se reporta pero con log.fatal de revisión humana, nunca en silencio', async () => {
    const anulada = abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), ev('CANCEL_SUCCESS', { pspReference: '555' })] })
    const m = montar({ abiertas: [anulada], pagos: () => [pago(555, 'approved')] })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHARGE_SUCCESS', pspReference: '555' }))
    expect(m.log.fatal).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true, pagoMercadoPago: 555 }), expect.stringMatching(/anulada/))
  })

  it('M1: sin CANCEL_SUCCESS el aprobado recuperado no levanta log.fatal', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(555, 'approved')] })
    await m.correr()
    expect(m.log.fatal).not.toHaveBeenCalled()
  })

  it('L3: id de transacción del que no se deriva la referencia → log.warn y no se consulta', async () => {
    const m = montar({ abiertas: [abierta({ id: 'no-es-un-id' })] })
    await m.correr()
    expect(m.mercadopago.buscarPagosPorReferencia).not.toHaveBeenCalled()
    expect(m.log.warn).toHaveBeenCalledWith({ transactionId: 'no-es-un-id' }, expect.stringMatching(/referencia/))
  })

  it('M3: las preferencias aún vigentes no gastan consulta ni turno', async () => {
    const reciente = hace(60_000)
    const vigentes = Array.from({ length: MAX_POR_CORRIDA + 5 }, (_v, i) =>
      abierta({ id: txId(i + 100), createdAt: reciente, events: [ev('CHARGE_REQUEST', { pspReference: null, createdAt: reciente }), ev('CHARGE_ACTION_REQUIRED', { createdAt: reciente })] }),
    )
    const m = montar({ abiertas: [...vigentes, abierta()] })
    const r = await m.correr()
    expect(m.mercadopago.buscarPagosPorReferencia).toHaveBeenCalledTimes(1)
    expect(m.mercadopago.buscarPagosPorReferencia).toHaveBeenCalledWith(REF)
    expect(r.cobros).toMatchObject({ vigentes: MAX_POR_CORRIDA + 5, candidatas: 1, cerradas: 1 })
  })

  it('M3: sin memoria va de la más vieja a la más nueva (Saleor lista de la más nueva a la más vieja)', async () => {
    const n = MAX_POR_CORRIDA + 3
    // i = 0 es la más nueva; i = n - 1, la más vieja.
    const muchas = Array.from({ length: n }, (_v, i) => {
      const t = hace(VENCIDA + i * 60_000)
      return abierta({ id: txId(i + 10), createdAt: t, events: [ev('CHARGE_REQUEST', { pspReference: null, createdAt: t }), ev('CHARGE_ACTION_REQUIRED', { createdAt: t })] })
    })
    const m = montar({ abiertas: muchas })
    await m.correr()
    const consultadas = m.mercadopago.buscarPagosPorReferencia.mock.calls.map((c) => c[0])
    expect(consultadas[0]).toBe(referenciaParaMercadoPago(txId(n - 1 + 10)))
    expect(consultadas).not.toContain(referenciaParaMercadoPago(txId(10)))
  })

  it('M3: con memoria, la corrida siguiente atiende primero las que quedaron sin turno', async () => {
    const n = MAX_POR_CORRIDA + 3
    const muchas = Array.from({ length: n }, (_v, i) => {
      const t = hace(VENCIDA + i * 60_000)
      return abierta({ id: txId(i + 10), createdAt: t, events: [ev('CHARGE_REQUEST', { pspReference: null, createdAt: t }), ev('CHARGE_ACTION_REQUIRED', { createdAt: t })] })
    })
    const memoria = nuevaMemoriaConciliacion()
    // Pagos en curso: nada se cierra, las mismas siguen abiertas en la segunda corrida.
    const primera = montar({ abiertas: muchas, memoria, pagos: () => [pago(1, 'pending')] })
    await primera.correr()
    const sinTurno = muchas.map((t) => referenciaParaMercadoPago(t.id)).filter((ref) => !primera.mercadopago.buscarPagosPorReferencia.mock.calls.some((c) => c[0] === ref))
    expect(sinTurno).toHaveLength(3)
    const segunda = montar({ abiertas: muchas, memoria, pagos: () => [pago(1, 'pending')], ahora: () => new Date(AHORA.getTime() + 15 * 60_000) })
    await segunda.correr()
    expect(segunda.mercadopago.buscarPagosPorReferencia.mock.calls.slice(0, 3).map((c) => c[0]).sort()).toEqual([...sinTurno].sort())
  })

  it('M3: el mismo aviso de revisión humana no se repite como error en cada corrida (baja a warn con repetido)', async () => {
    const ambigua = abierta({ events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_REQUEST', { pspReference: null, amount: 9000 }), ev('CHARGE_ACTION_REQUIRED')] })
    const memoria = nuevaMemoriaConciliacion()
    const primera = montar({ abiertas: [ambigua], memoria })
    await primera.correr()
    expect(primera.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    const segunda = montar({ abiertas: [ambigua], memoria })
    await segunda.correr()
    expect(segunda.log.error).not.toHaveBeenCalled()
    expect(segunda.log.warn).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true, repetido: true }), expect.any(String))
  })

  it(`como mucho ${MAX_POR_CORRIDA} por corrida`, async () => {
    const muchas = Array.from({ length: MAX_POR_CORRIDA + 3 }, (_v, i) => abierta({ id: txId(i + 10) }))
    const m = montar({ abiertas: muchas })
    await m.correr()
    expect(m.mercadopago.buscarPagosPorReferencia).toHaveBeenCalledTimes(MAX_POR_CORRIDA)
  })

  it('Saleor falla al listar → errorApi, nada más', async () => {
    const m = montar({ abiertas: new Error('caído') })
    const r = await m.correr()
    expect(r.cobros.errorApi).toBe(true)
  })

  it('alreadyProcessed cuenta como ya reportada; INCORRECT_DETAILS es error con revisión humana', async () => {
    const ya = montar({ abiertas: [abierta()], reporte: () => Promise.resolve({ alreadyProcessed: true, errors: [] }) })
    expect((await ya.correr()).cobros).toMatchObject({ yaReportadas: 1 })
    const mal = montar({ abiertas: [abierta()], reporte: () => Promise.resolve({ alreadyProcessed: false, errors: [{ field: null, message: null, code: 'INCORRECT_DETAILS' }] }) })
    expect((await mal.correr()).cobros).toMatchObject({ errores: 1 })
    expect(mal.log.fatal).toHaveBeenCalled()
  })

  it('un fallo de Saleor al reportar no tumba la corrida: sigue con las demás', async () => {
    const m = montar({ abiertas: [abierta(), abierta({ id: txId(2) })], reporte: vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue({ alreadyProcessed: false, errors: [] }) as never })
    const r = await m.correr()
    expect(r.cobros).toMatchObject({ errores: 1, cerradas: 1 })
  })
})

const cobrada = (n: number, extra: Partial<TransaccionConciliable> = {}): TransaccionConciliable =>
  abierta({
    id: txId(n),
    chargedAmount: 120000,
    checkoutId: 'Q2hlY2tvdXQ6MQ==',
    orderId: null,
    events: [ev('CHARGE_REQUEST', { pspReference: null }), ev('CHARGE_ACTION_REQUIRED'), ev('CHARGE_SUCCESS', { pspReference: String(550 + n) })],
    ...extra,
  })
const AJENA = { createdBy: { __typename: 'App', id: 'QXBwOjI=' } }
const avisoDoble = expect.stringContaining('posible doble cobro. Revisión humana')

describe('B-3071: dos transacciones cobradas del mismo carrito o pedido', () => {
  it('mismo checkout → un solo error de revisión humana; ni reporta a Saleor ni consulta Mercado Pago', async () => {
    const m = montar({ abiertas: [cobrada(2), cobrada(1)] })
    const r = await m.correr()
    expect(m.log.error).toHaveBeenCalledTimes(1)
    expect(m.log.error).toHaveBeenCalledWith(
      {
        orderId: null,
        checkoutId: 'Q2hlY2tvdXQ6MQ==',
        transacciones: [
          { transactionId: txId(1), importe: 120000, psp: ['551'] },
          { transactionId: txId(2), importe: 120000, psp: ['552'] },
        ].sort((a, b) => (a.transactionId < b.transactionId ? -1 : 1)),
        revisionHumana: true,
      },
      avisoDoble,
    )
    expect(m.log.fatal).not.toHaveBeenCalled()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(m.mercadopago.buscarPagosPorReferencia).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ doblesCobros: 1, revisionHumana: 1, candidatas: 0 })
  })

  it('mismo pedido con checkout nulo (carrito ya convertido) → marca', async () => {
    const enPedido = { checkoutId: null, orderId: 'T3JkZXI6MQ==' }
    const m = montar({ abiertas: [cobrada(1, enPedido), cobrada(2, enPedido)] })
    const r = await m.correr()
    expect(m.log.error).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'T3JkZXI6MQ==', revisionHumana: true }), avisoDoble)
    expect(r.cobros).toMatchObject({ doblesCobros: 1 })
  })

  it.each([
    ['en checkouts distintos', [cobrada(1), cobrada(2, { checkoutId: 'Q2hlY2tvdXQ6Mg==' })]],
    ['una con chargedAmount 0 (reembolsada)', [cobrada(1), cobrada(2, { chargedAmount: 0 })]],
    ['una pendiente sin CHARGE_SUCCESS', [cobrada(1), cobrada(2, { events: [ev('CHARGE_ACTION_REQUIRED', { createdAt: hace(0) })] })]],
    ['dos ajenas', [cobrada(1, AJENA), cobrada(2, AJENA)]],
    ['sin pedido ni checkout', [cobrada(1, { checkoutId: null }), cobrada(2, { checkoutId: null })]],
  ])('no marca: %s', async (_t, abiertas) => {
    const m = montar({ abiertas })
    const r = await m.correr()
    expect(m.log.error).not.toHaveBeenCalled()
    expect(r.cobros).toMatchObject({ doblesCobros: 0, revisionHumana: 0 })
  })

  it('una ajena y una propia → marca, y la ajena va señalada', () => {
    const grupos = gruposConDobleCobro([cobrada(1), cobrada(2, AJENA)], APP_ID)
    expect(grupos).toHaveLength(1)
    expect(grupos[0]!.transacciones).toEqual(
      expect.arrayContaining([
        { transactionId: txId(1), importe: 120000, psp: ['551'] },
        { transactionId: txId(2), importe: 120000, psp: ['552'], ajena: true },
      ]),
    )
  })

  it('con la misma memoria la corrida siguiente baja a warn repetido', async () => {
    const memoria = nuevaMemoriaConciliacion()
    const abiertas = [cobrada(1), cobrada(2)]
    await montar({ abiertas, memoria }).correr()
    const segunda = montar({ abiertas, memoria })
    const r = await segunda.correr()
    expect(segunda.log.error).not.toHaveBeenCalled()
    expect(segunda.log.warn).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true, repetido: true }), avisoDoble)
    expect(r.cobros).toMatchObject({ doblesCobros: 1 })
  })

  it('si el aviso falla, la corrida sigue conciliando y deja el fallo en el log sin su texto', async () => {
    const rota = cobrada(3)
    Object.defineProperty(rota, 'orderId', {
      get: () => {
        throw new TypeError('comprador@example.com')
      },
    })
    const m = montar({ abiertas: [rota, abierta()], pagos: () => [pago(555, 'approved')] })
    const r = await m.correr()
    expect(m.log.error).toHaveBeenCalledWith({ paso: 'cobros', tipo: 'TypeError' }, expect.stringContaining('doble cobro'))
    expect(JSON.stringify(m.log.error.mock.calls)).not.toMatch(/comprador@example\.com/)
    expect(r.cobros).toMatchObject({ recuperadas: 1, doblesCobros: 0 })
  })

  it('tras reembolsar una, la clave se poda de la memoria', async () => {
    const memoria = nuevaMemoriaConciliacion()
    await montar({ abiertas: [cobrada(1), cobrada(2)], memoria }).correr()
    expect([...memoria.keys()].filter((k) => k.startsWith('doble:'))).toHaveLength(1)
    await montar({ abiertas: [cobrada(1), cobrada(2, { chargedAmount: 0 })], memoria }).correr()
    expect([...memoria.keys()].filter((k) => k.startsWith('doble:'))).toHaveLength(0)
  })
})

const conReembolso = (eventos: EventoConFecha[], extra: Partial<TransaccionConciliable> = {}) =>
  abierta({ chargedAmount: 120000, refundPendingAmount: 5000, pspReference: '555', events: eventos, ...extra })
const COBRO = ev('CHARGE_SUCCESS', { pspReference: '555' })
const SOLICITADO = hace(MARGEN_REEMBOLSO_MS + 60_000)
const SIN_ID = '555:reembolso-sin-id:0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a'
const reembolso = (id: number, status: string, extra: Record<string, unknown> = {}) => ({ id, payment_id: 555, amount: 5000, status, date_created: SOLICITADO, ...extra })

describe('reembolsos pendientes (REFUND_REQUEST sin cierre)', () => {
  it('con id conocido y approved → REFUND_SUCCESS con el MISMO psp e importe del request', async () => {
    const m = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000, createdAt: SOLICITADO })])], reembolsos: () => [reembolso(777, 'approved')] })
    const r = await m.correr()
    expect(m.mercadopago.listarReembolsos).toHaveBeenCalledWith('555')
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith({ transactionId: TX, type: 'REFUND_SUCCESS', amount: 5000, pspReference: '777', message: expect.any(String) })
    expect(r.reembolsos).toMatchObject({ cerradasExito: 1 })
  })

  it.each(['rejected', 'cancelled'])('con id conocido y %s → REFUND_FAILURE', async (status) => {
    const m = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000, createdAt: SOLICITADO })])], reembolsos: () => [reembolso(777, status)] })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'REFUND_FAILURE', pspReference: '777', amount: 5000 }))
  })

  it('B-2877: un REFUND_REQUEST con referencia fallida cerrado por su REFUND_FAILURE no es candidato', async () => {
    const FALLIDA = '555:reembolso-fallido:0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a'
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: FALLIDA, amount: 5000, createdAt: SOLICITADO }), ev('REFUND_FAILURE', { pspReference: FALLIDA, amount: 5000 })])],
      reembolsos: () => [reembolso(780, 'approved')],
    })
    const r = await m.correr()
    expect(m.mercadopago.listarReembolsos).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ candidatas: 0 })
  })

  it('B-2877: un REFUND_REQUEST abierto con referencia fallida no se consulta en Mercado Pago: revisión humana', async () => {
    const FALLIDA = '555:reembolso-fallido:0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a'
    const m = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: FALLIDA, amount: 5000, createdAt: SOLICITADO })])], reembolsos: () => [reembolso(780, 'approved')] })
    const r = await m.correr()
    expect(m.mercadopago.listarReembolsos).not.toHaveBeenCalled()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1 })
  })

  it('con id conocido aún in_process → en espera, sin reportar', async () => {
    const m = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000, createdAt: SOLICITADO })])], reembolsos: () => [reembolso(777, 'in_process')] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ enEspera: 1 })
  })

  it('con id que Mercado Pago no lista → revisión humana, sin reportar', async () => {
    const m = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000, createdAt: SOLICITADO })])], reembolsos: () => [reembolso(778, 'approved')] })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1 })
  })

  it('sin id: un único reembolso del importe en la ventana → se casa y cierra con el psp sin id', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(780, 'approved'), reembolso(781, 'approved', { amount: 9000 })],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'REFUND_SUCCESS', pspReference: SIN_ID, amount: 5000 }))
    expect(r.reembolsos).toMatchObject({ cerradasExito: 1 })
  })

  it('sin id: los reembolsos ya conocidos en Saleor no son candidatos', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_SUCCESS', { pspReference: '780', amount: 5000 }), ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(780, 'approved')],
    })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'REFUND_FAILURE', pspReference: SIN_ID, message: MENSAJE_REEMBOLSO_NO_REGISTRADO }))
  })

  it('sin id: un reembolso desconocido del importe FUERA de la ventana → revisión humana, nunca «no registrado» (revisión B-2822)', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(780, 'approved', { date_created: hace(MARGEN_REEMBOLSO_MS + 3 * 60 * 60_000) })],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1 })
  })

  it('sin id: otro sin-id del mismo importe YA CERRADO → revisión humana (pudo casarse con el mismo reembolso; revisión B-2822)', async () => {
    const otro = '555:reembolso-sin-id:otra-clave'
    const m = montar({
      conReembolso: [
        conReembolso([
          COBRO,
          ev('REFUND_REQUEST', { pspReference: otro, amount: 5000, createdAt: SOLICITADO }),
          ev('REFUND_SUCCESS', { pspReference: otro, amount: 5000, createdAt: SOLICITADO }),
          ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO }),
        ]),
      ],
      reembolsos: () => [reembolso(780, 'approved')],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1 })
  })

  it('el listado de reembolsos con forma inesperada ([NV]) → revisión humana, no reintento silencioso (revisión B-2822)', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => Promise.reject(new MercadoPagoRespuestaInvalida('Mercado Pago devolvió un listado de reembolsos sin la forma documentada')),
    })
    const r = await m.correr()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1, sinComprobar: 0 })
    expect(m.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('M4: sin candidatos del importe pero con un reembolso desconocido de OTRO importe en la ventana → revisión humana, no «no registrado»', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(782, 'approved', { amount: 4999 })],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1, cerradasFallo: 0 })
  })

  it('M4: un desconocido de otro importe SIN fecha legible también impide el «no registrado»', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(782, 'approved', { amount: 4999, date_created: undefined })],
    })
    const r = await m.correr()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1, cerradasFallo: 0 })
  })

  it('M4: un desconocido de otro importe FUERA de la ventana no bloquea el «no registrado»', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(782, 'approved', { amount: 4999, date_created: hace(MARGEN_REEMBOLSO_MS + 3 * 60 * 60_000) })],
    })
    await m.correr()
    expect(m.saleor.reportarEvento).toHaveBeenCalledWith(expect.objectContaining({ type: 'REFUND_FAILURE', message: MENSAJE_REEMBOLSO_NO_REGISTRADO }))
  })

  it('sin id: dos candidatos → revisión humana (nunca se adivina)', async () => {
    const m = montar({
      conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])],
      reembolsos: () => [reembolso(780, 'approved'), reembolso(781, 'approved')],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 1 })
  })

  it('sin id: otro sin-id abierto del mismo importe → revisión humana', async () => {
    const otro = '555:reembolso-sin-id:otra-clave'
    const m = montar({
      conReembolso: [
        conReembolso([
          COBRO,
          ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO }),
          ev('REFUND_REQUEST', { pspReference: otro, amount: 5000, createdAt: SOLICITADO }),
        ]),
      ],
      reembolsos: () => [reembolso(780, 'approved')],
    })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinDecidir: 2 })
  })

  it('sin id y sin candidatos dentro del margen → espera; pasado el margen → REFUND_FAILURE (no existe en MP)', async () => {
    const reciente = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: hace(60_000) })])] })
    expect((await reciente.correr()).reembolsos).toMatchObject({ enEspera: 1 })
    expect(reciente.saleor.reportarEvento).not.toHaveBeenCalled()
    const vieja = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: SIN_ID, amount: 5000, createdAt: SOLICITADO })])] })
    expect((await vieja.correr()).reembolsos).toMatchObject({ cerradasFallo: 1 })
  })

  it('requests ya cerrados o sin pendiente en Saleor no se consultan', async () => {
    const cerrado = conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000 }), ev('REFUND_SUCCESS', { pspReference: '777', amount: 5000 })])
    const sinPendiente = conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '778', amount: 5000 })], { refundPendingAmount: 0 })
    const ajena = conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '779', amount: 5000 })], { createdBy: { __typename: 'App', id: 'QXBwOjI=' } })
    const m = montar({ conReembolso: [cerrado, sinPendiente, ajena] })
    await m.correr()
    expect(m.mercadopago.listarReembolsos).not.toHaveBeenCalled()
  })

  it('Mercado Pago falla al listar reembolsos → sin comprobar, sin reportar', async () => {
    const m = montar({ conReembolso: [conReembolso([COBRO, ev('REFUND_REQUEST', { pspReference: '777', amount: 5000, createdAt: SOLICITADO })])], reembolsos: () => Promise.reject(new MercadoPagoHttpError('x', 503)) })
    const r = await m.correr()
    expect(m.saleor.reportarEvento).not.toHaveBeenCalled()
    expect(r.reembolsos).toMatchObject({ sinComprobar: 1 })
  })
})

describe('la corrida nunca lanza y los logs no llevan datos del pagador', () => {
  it('con todo fallando devuelve contadores', async () => {
    const m = montar({ abiertas: new Error('x'), conReembolso: new Error('y') })
    await expect(m.correr()).resolves.toMatchObject({ cobros: { errorApi: true }, reembolsos: { errorApi: true } })
  })

  it('el email del pagador que devuelve Mercado Pago no llega al log', async () => {
    const m = montar({ abiertas: [abierta()], pagos: () => [pago(1, 'charged_back', { payer: { email: 'comprador@example.com' } })] })
    await m.correr()
    const todo = JSON.stringify([m.log.info.mock.calls, m.log.warn.mock.calls, m.log.error.mock.calls, m.log.fatal.mock.calls])
    expect(todo).not.toMatch(/comprador@example\.com/)
  })
})
