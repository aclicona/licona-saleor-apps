// Contrato transversal (B-1080), versión de mercadopago: «todo webhook síncrono responde dentro del plazo
// global» y abre `crearPlazo()` al llegar. Gemelo reducido de apps/wompi/src/webhooks/contrato-plazo.test.ts:
// en la parte 1 de B-430 ningún handler llama a Mercado Pago, así que solo queda el tramo de la firma
// (JWKS en su peor caso y firmas lentas, B-1105). La parte 3 añadirá los escenarios de red colgada.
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

const manejadores = manejadoresSincronos({ activa: true, mercadopago: { accessToken: 'a', webhookSecret: 'b', publicKey: 'c' } })
const sincronos = webhooksSincronos(construirManifiesto('https://app.test').webhooks)

async function respuestaAlMs(ruta: string, firmaMs: number): Promise<number> {
  vi.mocked(verifySaleorWebhook).mockImplementation(() => new Promise<void>((res) => setTimeout(res, firmaMs)) as never)
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: '{}', body: { action: { amount: 3000 } }, headers: {}, log } as unknown as FastifyRequest
  const t0 = Date.now()
  let alMs = Infinity
  const reply = {
    status: () => reply,
    send: () => {
      alMs = Math.min(alMs, Date.now() - t0)
      return reply
    },
  }
  const promesa = manejadores[ruta](req, reply as unknown as FastifyReply)
  await vi.runAllTimersAsync()
  await promesa
  return alMs
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
})
afterEach(() => {
  vi.useRealTimers()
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
    const fuente = readFileSync(new URL('./manejador-apagado.ts', import.meta.url), 'utf8')
    expect(fuente).toMatch(/return async function manejadorApagado\(req, reply\) \{\s*const plazo = crearPlazo\(\)/)
    expect(fuente).toMatch(/finally \{\s*plazo\.limpiar\(\)/)
  })

  for (const { ruta } of sincronos) {
    for (const firmaMs of FIRMAS_MS) {
      it(`${ruta} [firma ${firmaMs} ms] -> responde dentro del plazo`, async () => {
        expect(await respuestaAlMs(ruta, firmaMs)).toBeLessThanOrEqual(PLAZO_WEBHOOK_SINCRONO_MS)
      })
    }
  }
})
