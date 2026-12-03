// B-430 parte 5 (B-2822): la conciliación cableada como la usa index.ts. Toda la red pasa por dobles de `fetch`.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigPagos } from '../config.js'
import { MENSAJE_PREFERENCIA_VENCIDA } from '../lib/conciliacion.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import { URL_API_MERCADOPAGO, type FetchFn } from '../mercadopago/cliente.js'
import { conciliacionMercadoPago } from './sincronos.js'

const ENCENDIDA: ConfigPagos = {
  activa: true,
  mercadopago: { accessToken: 'TEST-token-ficticio', webhookSecret: 's', publicKey: 'p', appUrl: 'https://mp.example.test', storefrontUrl: 'https://t.example.test' },
}
const APP_ID = 'QXBwOjE='
const TX = Buffer.from('TransactionItem:5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f').toString('base64')
const AHORA = new Date('2026-12-03T12:00:00.000Z')
const HACE_DOS_HORAS = new Date(AHORA.getTime() - 2 * 60 * 60_000).toISOString()
const json = (cuerpo: unknown) => new Response(JSON.stringify(cuerpo), { status: 200, headers: { 'Content-Type': 'application/json' } })
const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() })

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('conciliacionMercadoPago (cableado de sincronos.ts)', () => {
  it('apagada → undefined: index.ts no arma temporizador', () => {
    expect(conciliacionMercadoPago({ activa: false })).toBeUndefined()
  })

  it('encendida sin token de Saleor → no registrada y la corrida no hace red', async () => {
    vi.stubEnv('SALEOR_API_URL', '')
    vi.stubEnv('SALEOR_APP_TOKEN', '')
    const fetchFn = vi.fn<Parameters<FetchFn>, Promise<Response>>()
    const c = conciliacionMercadoPago(ENCENDIDA, { fetchFn, fetchSaleor: fetchFn })!
    expect(c.registrada()).toBe(false)
    await expect(c.conciliar(log())).resolves.toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('encendida y registrada → lista en Saleor, busca en Mercado Pago y cierra la preferencia vencida', async () => {
    vi.stubEnv('SALEOR_API_URL', 'https://saleor.example.test/graphql/')
    vi.stubEnv('SALEOR_APP_TOKEN', 'tok-ficticio')
    const fetchMp = vi.fn<Parameters<FetchFn>, Promise<Response>>((url) => {
      expect(String(url)).toBe(`${URL_API_MERCADOPAGO}/v1/payments/search?external_reference=${referenciaParaMercadoPago(TX)}&sort=date_created&criteria=desc`)
      return Promise.resolve(json({ results: [], paging: { total: 0 } }))
    })
    const reportes: unknown[] = []
    const fetchSaleor = vi.fn<Parameters<FetchFn>, Promise<Response>>((_url, init) => Promise.resolve(responderSaleor(init)))
    function responderSaleor(init: RequestInit): Response {
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> }
      if (query.startsWith('mutation')) {
        reportes.push(variables)
        return json({ data: { transactionEventReport: { alreadyProcessed: false, errors: [] } } })
      }
      const abiertas = query.includes('CHARGE_ACTION_REQUIRED')
      const nodo = {
        id: TX,
        pspReference: 'pref-1',
        createdAt: HACE_DOS_HORAS,
        createdBy: { __typename: 'App', id: APP_ID },
        chargedAmount: { amount: 0 },
        refundPendingAmount: { amount: 0 },
        events: [
          { type: 'CHARGE_REQUEST', pspReference: null, createdAt: HACE_DOS_HORAS, amount: { amount: 120000, currency: 'COP' } },
          { type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-1', createdAt: HACE_DOS_HORAS, amount: { amount: 120000, currency: 'COP' } },
        ],
      }
      return json({ data: { app: { id: APP_ID }, transactions: { pageInfo: { hasNextPage: false, endCursor: null }, edges: abiertas ? [{ node: nodo }] : [] } } })
    }
    const c = conciliacionMercadoPago(ENCENDIDA, { fetchFn: fetchMp, fetchSaleor, ahora: () => AHORA })!
    expect(c.registrada()).toBe(true)
    const r = await c.conciliar(log())
    expect(r?.cobros).toMatchObject({ candidatas: 1, cerradas: 1 })
    expect(reportes).toEqual([
      { transactionId: TX, type: 'CHARGE_FAILURE', amount: '120000', pspReference: 'pref-1', message: MENSAJE_PREFERENCIA_VENCIDA, availableActions: [] },
    ])
  })

  it('index.ts solo arma la conciliación desde conciliacionMercadoPago(config) y tras escuchar', () => {
    const indexTs = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(indexTs).toMatch(/const conciliacion = conciliacionMercadoPago\(config\)/)
    expect(indexTs).toMatch(/if \(!conciliacion\) return/)
    expect(indexTs).toMatch(/app\.listen\([\s\S]*arrancarConciliacion\(\)/)
  })
})
