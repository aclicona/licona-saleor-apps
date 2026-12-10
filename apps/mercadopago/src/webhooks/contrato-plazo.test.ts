// Contrato transversal (B-1080), versión de mercadopago: «todo webhook síncrono responde dentro del plazo
// global» y abre `crearPlazo()` al llegar. Gemelo reducido de apps/wompi/src/webhooks/contrato-plazo.test.ts:
// el tramo de la firma (JWKS en su peor caso y firmas lentas, B-1105) y, desde la parte 3 (B-2820), Mercado
// Pago colgado: un `fetch` doble que solo termina cuando le abortan la señal.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import type { FastifyReply, FastifyRequest } from 'fastify'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { PLAZO_WEBHOOK_SINCRONO_MS, verifySaleorWebhook, webhooksSincronos } from '@licona/webhook-utils'
import { construirManifiesto } from '../manifest.js'
import { manejadoresSincronos } from './sincronos.js'

const SALEOR_ESPERA_MS = 18_000
const FIRMAS_MS = [5_000, 12_000, 14_900]

/** Mercado Pago colgado: la petición solo termina cuando se aborta su señal (timeout propio o plazo global). */
const fetchColgado = (_url: string, init: RequestInit) =>
  new Promise<Response>((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('abortada'))))

const manejadores = manejadoresSincronos(
  { activa: true, mercadopago: { accessToken: 'a', webhookSecret: 'b', publicKey: 'c', appUrl: 'https://mp.example.test', storefrontUrl: 'https://tienda.example.test' } },
  { fetchFn: fetchColgado },
)
const sincronos = webhooksSincronos(construirManifiesto('https://app.test').webhooks)

const TX_ID = Buffer.from('TransactionItem:5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f').toString('base64')
/** Cuerpo con el que initialize y process sí llegan a llamar a Mercado Pago. */
const CUERPO_COMPLETO = {
  // pspReference numérico: el reembolso solo llama a Mercado Pago sobre el id de un pago.
  transaction: { id: TX_ID, pspReference: '1234567890' },
  sourceObject: { id: Buffer.from('Checkout:1').toString('base64'), transactions: [] },
  action: { amount: 3000, currency: 'COP' },
  // Reembolso y anulación exigen la clave de la acción (Saleor ≥ 3.23, revisión H1) antes de llamar a Mercado Pago.
  idempotencyKey: '0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a',
}

async function respuestaAlMs(
  ruta: string,
  firmaMs: number,
  body: unknown = { action: { amount: 3000 } },
  handlers: typeof manejadores = manejadores,
): Promise<number> {
  vi.mocked(verifySaleorWebhook).mockImplementation(() => new Promise<void>((res) => setTimeout(res, firmaMs)) as never)
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: '{}', body, headers: {}, log } as unknown as FastifyRequest
  const t0 = Date.now()
  let alMs = Infinity
  const reply = {
    status: () => reply,
    send: () => {
      alMs = Math.min(alMs, Date.now() - t0)
      return reply
    },
  }
  const promesa = handlers[ruta](req, reply as unknown as FastifyReply)
  await vi.runAllTimersAsync()
  await promesa
  return alMs
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  // URLs https: sin ellas el cliente rechaza la preferencia antes de la red y el escenario colgado no se ejercería.
  vi.stubEnv('APP_URL', 'https://mp.example.test')
  vi.stubEnv('STOREFRONT_URL', 'https://tienda.example.test')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('contrato «los webhooks síncronos responden dentro del plazo» (B-1080, mercadopago)', () => {
  it('el plazo compartido deja margen bajo los 18 s de Saleor', () => {
    expect(PLAZO_WEBHOOK_SINCRONO_MS).toBeLessThan(SALEOR_ESPERA_MS)
  })

  it('los handlers registrados son exactamente los webhooks síncronos del manifiesto', () => {
    expect(Object.keys(manejadores).sort()).toEqual(sincronos.map((w) => w.ruta).sort())
  })

  it('index.ts registra el mapa completo de handlers síncronos', () => {
    const indexTs = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(indexTs).toMatch(/Object\.entries\(manejadoresSincronos\(config\)\)\)\s*app\.post\(ruta, manejador\)/)
  })

  it('el esqueleto común abre crearPlazo() en su primera línea y lo limpia en un finally', () => {
    const fuente = readFileSync(new URL('./manejador-firmado.ts', import.meta.url), 'utf8')
    expect(fuente).toMatch(/return async function manejadorFirmado\(req, reply\) \{\s*const plazo = crearPlazo\(\)/)
    expect(fuente).toMatch(/finally \{\s*plazo\.limpiar\(\)/)
  })

  it('todo handler síncrono se construye sobre el esqueleto común', () => {
    for (const archivo of [
      'manejador-apagado.ts',
      'transaction-initialize.ts',
      'transaction-process.ts',
      'transaction-charge.ts',
      'transaction-refund.ts',
      'transaction-cancel.ts',
    ]) {
      expect(readFileSync(new URL(`./${archivo}`, import.meta.url), 'utf8')).toMatch(/crearManejadorFirmado\(/)
    }
  })

  for (const ruta of [
    '/api/webhooks/transaction-initialize-session',
    '/api/webhooks/transaction-process-session',
    // Parte 5 (B-2822): reembolso (consulta previa con tope propio + creación) y anulación (búsqueda + PUT).
    '/api/webhooks/transaction-refund-requested',
    '/api/webhooks/transaction-cancelation-requested',
  ]) {
    for (const firmaMs of [0, 5_000]) {
      it(`${ruta} [firma ${firmaMs} ms, Mercado Pago colgado] -> responde dentro del plazo`, async () => {
        const alMs = await respuestaAlMs(ruta, firmaMs, CUERPO_COMPLETO)
        expect(alMs).toBeLessThanOrEqual(PLAZO_WEBHOOK_SINCRONO_MS)
        // Prueba de que de verdad esperó a la red colgada (no respondió antes de llamar a Mercado Pago).
        expect(alMs).toBeGreaterThan(firmaMs + 1_000)
      })
    }
  }

  // B-3070: la guardia encuentra una preferencia anterior sin pagos, y vencerla (PUT) se queda colgado.
  for (const firmaMs of [0, 5_000]) {
    it(`transaction-initialize [firma ${firmaMs} ms, PUT de vencer colgado] -> responde dentro del plazo`, async () => {
      const fetchFn = vi.fn((url: string, init: RequestInit) =>
        init.method === 'GET' ? Promise.resolve(new Response('{"results":[]}')) : fetchColgado(url, init),
      )
      const handlers = manejadoresSincronos(
        { activa: true, mercadopago: { accessToken: 'a', webhookSecret: 'b', publicKey: 'c', appUrl: 'https://mp.example.test', storefrontUrl: 'https://tienda.example.test' } },
        { fetchFn },
      )
      const previa = {
        id: Buffer.from('TransactionItem:00000000-0000-4000-8000-000000000002').toString('base64'),
        pspReference: 'pref-1',
        createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        createdBy: null,
        events: [],
      }
      const cuerpo = { ...CUERPO_COMPLETO, sourceObject: { ...CUERPO_COMPLETO.sourceObject, transactions: [previa] } }
      const alMs = await respuestaAlMs('/api/webhooks/transaction-initialize-session', firmaMs, cuerpo, handlers)
      expect(alMs).toBeLessThanOrEqual(PLAZO_WEBHOOK_SINCRONO_MS)
      expect(fetchFn.mock.calls.map((c) => c[1].method)).toEqual(['GET', 'PUT'])
    })
  }

  for (const { ruta } of sincronos) {
    for (const firmaMs of FIRMAS_MS) {
      it(`${ruta} [firma ${firmaMs} ms] -> responde dentro del plazo`, async () => {
        expect(await respuestaAlMs(ruta, firmaMs)).toBeLessThanOrEqual(PLAZO_WEBHOOK_SINCRONO_MS)
      })
    }
  }
})
