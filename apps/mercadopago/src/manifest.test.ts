import { describe, expect, it } from 'vitest'
import { webhooksSincronos } from '@licona/webhook-utils'
import { readFileSync } from 'node:fs'
import { RUTAS_WEBHOOKS, construirManifiesto } from './manifest.js'

const EVENTOS = [
  'PAYMENT_GATEWAY_INITIALIZE_SESSION',
  'TRANSACTION_INITIALIZE_SESSION',
  'TRANSACTION_PROCESS_SESSION',
  'TRANSACTION_CHARGE_REQUESTED',
  'TRANSACTION_REFUND_REQUESTED',
  'TRANSACTION_CANCELATION_REQUESTED',
]

describe('manifiesto de mercadopago', () => {
  const URL_APP = 'https://mercadopago.example.com'
  const m = construirManifiesto(URL_APP)

  it('identidad de la App', () => {
    expect(m.id).toBe('app.licona.mercadopago')
    expect(m.name).toBe('Mercado Pago')
    expect(m.tokenTargetUrl).toBe(`${URL_APP}/api/register`)
  })

  it('mismos permisos que wompi: HANDLE_PAYMENTS y HANDLE_CHECKOUTS', () => {
    expect(m.permissions).toEqual(['HANDLE_PAYMENTS', 'HANDLE_CHECKOUTS'])
  })

  it('los 6 webhooks síncronos de pago, uno por evento y ninguno asíncrono', () => {
    expect(m.webhooks.map((w) => w.syncEvents)).toEqual(EVENTOS.map((e) => [e]))
    for (const w of m.webhooks) expect(w).not.toHaveProperty('asyncEvents')
    expect(webhooksSincronos(m.webhooks)).toHaveLength(6)
  })

  it('cada targetUrl cuelga de APP_URL y es una de las rutas que registra index.ts', () => {
    const rutas = m.webhooks.map((w) => w.targetUrl)
    expect(rutas).toEqual(Object.values(RUTAS_WEBHOOKS).map((r) => `${URL_APP}${r}`))
  })

  it('las subscriptions son literalmente las de wompi (contrato ya probado contra el fork)', () => {
    // Se lee el FUENTE de wompi (no se importa: quedaría fuera del rootDir de esta App).
    const fuenteWompi = readFileSync(new URL('../../wompi/src/manifest.ts', import.meta.url), 'utf8')
    const queriesWompi = [...fuenteWompi.matchAll(/query: `([^`]*)`/g)].map((x) => x[1])
    expect(queriesWompi).toHaveLength(6)
    expect(m.webhooks.map((w) => w.query)).toEqual(queriesWompi)
  })
})
