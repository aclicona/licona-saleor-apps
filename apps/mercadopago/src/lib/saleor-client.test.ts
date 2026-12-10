// B-430 parte 5 (B-2822): listados de la conciliación y reporte de eventos de cierre. Red solo por un `fetch` doble.
import { describe, expect, it, vi } from 'vitest'
import { MAX_PAGINAS, crearClienteSaleor, type FetchFn } from './saleor-client.js'

const URL_SALEOR = 'https://saleor.example.test/graphql/'
const APP_ID = 'QXBwOjE='
const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })

function cliente(...respuestas: Response[]) {
  const fetchFn = vi.fn<Parameters<FetchFn>, Promise<Response>>()
  for (const r of respuestas) fetchFn.mockResolvedValueOnce(r)
  return { saleor: crearClienteSaleor({ apiUrl: URL_SALEOR, token: 'tok-ficticio', fetchFn }), fetchFn }
}
const peticion = (f: { mock: { calls: Array<Parameters<FetchFn>> } }, i = 0) => JSON.parse(String((f.mock.calls[i]![1] as RequestInit).body)) as { query: string; variables: Record<string, unknown> }

const nodo = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  pspReference: 'pref-1',
  createdAt: '2026-12-03T10:00:00+00:00',
  createdBy: { __typename: 'App', id: APP_ID },
  chargedAmount: { amount: 0 },
  refundPendingAmount: { amount: 0 },
  events: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-1', createdAt: '2026-12-03T10:00:00+00:00', amount: { amount: '120000.000', currency: 'COP' }, createdBy: { __typename: 'App', id: APP_ID } }],
  ...extra,
})
const pagina = (nodos: unknown[], hasNextPage = false, endCursor: string | null = null) =>
  json({ data: { app: { id: APP_ID }, transactions: { pageInfo: { hasNextPage, endCursor }, edges: nodos.map((node) => ({ node })) } } })

describe('listarTransaccionesAbiertas (CHARGE_ACTION_REQUIRED)', () => {
  it('pide desde la ventana, devuelve el id de la App y normaliza importes', async () => {
    const { saleor, fetchFn } = cliente(pagina([nodo('t1')]))
    const r = await saleor.listarTransaccionesAbiertas({ desde: new Date('2026-11-26T12:00:00.000Z') })
    expect(r.appId).toBe(APP_ID)
    expect(r.transacciones).toEqual([
      {
        id: 't1',
        pspReference: 'pref-1',
        createdAt: '2026-12-03T10:00:00+00:00',
        createdBy: { __typename: 'App', id: APP_ID },
        chargedAmount: 0,
        refundPendingAmount: 0,
        checkoutId: null,
        orderId: null,
        events: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-1', createdAt: '2026-12-03T10:00:00+00:00', amount: 120000, currency: 'COP', createdBy: { __typename: 'App', id: APP_ID } }],
      },
    ])
    const { query, variables } = peticion(fetchFn)
    expect(query).toMatch(/type: \{ eq: CHARGE_ACTION_REQUIRED \}/)
    expect(variables).toEqual({ desde: '2026-11-26T12:00:00.000Z', after: null })
  })

  it('B-3071: pide y mapea el checkout y el pedido de cada transacción (nulos si no vienen)', async () => {
    const { saleor, fetchFn } = cliente(pagina([nodo('t1', { checkout: { id: 'co-1' }, order: null }), nodo('t2', { checkout: null, order: { id: 'or-1' } })]))
    const r = await saleor.listarTransaccionesAbiertas({ desde: new Date() })
    expect(r.transacciones.map((t) => [t.checkoutId, t.orderId])).toEqual([['co-1', null], [null, 'or-1']])
    expect(peticion(fetchFn).query).toMatch(/checkout \{ id \}\s+order \{ id \}/)
  })

  it('pagina con el cursor y avisa al llegar al tope de páginas', async () => {
    const paginas = Array.from({ length: MAX_PAGINAS }, (_v, i) => pagina([nodo(`t${i}`)], true, `c${i}`))
    const { saleor, fetchFn } = cliente(...paginas)
    const alLlegarAlTope = vi.fn()
    const r = await saleor.listarTransaccionesAbiertas({ desde: new Date(), alLlegarAlTope })
    expect(r.transacciones).toHaveLength(MAX_PAGINAS)
    expect(fetchFn).toHaveBeenCalledTimes(MAX_PAGINAS)
    expect(peticion(fetchFn, 1).variables.after).toBe('c0')
    expect(alLlegarAlTope).toHaveBeenCalledOnce()
  })

  it('un error GraphQL o HTTP lanza (no es «sin transacciones»)', async () => {
    await expect(cliente(json({ errors: [{ message: 'x' }] })).saleor.listarTransaccionesAbiertas({ desde: new Date() })).rejects.toThrow()
    await expect(cliente(json({}, 502)).saleor.listarTransaccionesAbiertas({ desde: new Date() })).rejects.toThrow()
  })
})

describe('listarTransaccionesConReembolso (REFUND_REQUEST)', () => {
  it('filtra por REFUND_REQUEST y devuelve el pendiente de reembolso', async () => {
    const { saleor, fetchFn } = cliente(pagina([nodo('t1', { refundPendingAmount: { amount: '5000.000' } })]))
    const r = await saleor.listarTransaccionesConReembolso({ desde: new Date('2026-11-26T12:00:00.000Z') })
    expect(r.transacciones[0]!.refundPendingAmount).toBe(5000)
    expect(peticion(fetchFn).query).toMatch(/type: \{ eq: REFUND_REQUEST \}/)
  })
})

describe('reportarEvento (tipos de cierre de la parte 5)', () => {
  it.each(['CHARGE_FAILURE', 'REFUND_SUCCESS', 'REFUND_FAILURE'] as const)('%s viaja como variable, sin availableActions si no se dan', async (type) => {
    const { saleor, fetchFn } = cliente(json({ data: { transactionEventReport: { alreadyProcessed: false, errors: [] } } }))
    await saleor.reportarEvento({ transactionId: 't1', type, amount: 5000, pspReference: 'p', message: 'm' })
    const { variables } = peticion(fetchFn)
    expect(variables).toMatchObject({ type, amount: '5000', pspReference: 'p' })
    expect(variables).not.toHaveProperty('availableActions')
  })
})
