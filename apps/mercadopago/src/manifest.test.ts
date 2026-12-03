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

  // Se lee el FUENTE de wompi (no se importa: quedaría fuera del rootDir de esta App).
  const fuenteWompi = readFileSync(new URL('../../wompi/src/manifest.ts', import.meta.url), 'utf8')
  const queriesWompi = [...fuenteWompi.matchAll(/query: `([^`]*)`/g)].map((x) => x[1]!)
  const INICIO = EVENTOS.indexOf('TRANSACTION_INITIALIZE_SESSION')

  const PROCESO = EVENTOS.indexOf('TRANSACTION_PROCESS_SESSION')

  const REEMBOLSO = EVENTOS.indexOf('TRANSACTION_REFUND_REQUESTED')
  const ANULACION = EVENTOS.indexOf('TRANSACTION_CANCELATION_REQUESTED')
  const CON_MONEDA = [PROCESO, REEMBOLSO, ANULACION]
  const CON_CLAVE = [REEMBOLSO, ANULACION]

  it('las subscriptions son literalmente las de wompi salvo inicio, proceso, reembolso y anulación (contrato ya probado contra el fork)', () => {
    expect(queriesWompi).toHaveLength(6)
    const resto = (qs: string[]) => qs.filter((_q, i) => i !== INICIO && !CON_MONEDA.includes(i))
    expect(resto(m.webhooks.map((w) => w.query))).toEqual(resto(queriesWompi))
  })

  // L-2 (parte 3): el éxito del proceso exige COP. Parte 5 (B-2822): el reembolso parcial envía el importe en pesos
  // y exige COP; la anulación la pide por simetría (mismo `action`).
  // H1 (revisión de seguridad de la parte 5): reembolso y anulación piden además el `idempotencyKey` del evento,
  // que se repite en los reintentos de entrega de Saleor; sin él un reintento reembolsaría dos veces.
  it.each(CON_MONEDA.map((i) => [EVENTOS[i]!, i] as const))('la de %s es la de wompi más action.currency (y la clave si aplica)', (_evento, i) => {
    const q = m.webhooks[i]!.query
    expect(q).toContain('action { amount currency }')
    const sinClave = CON_CLAVE.includes(i) ? q.replace('\n      idempotencyKey', '') : q
    expect(sinClave.replace('action { amount currency }', 'action { amount }')).toBe(queriesWompi[i])
  })

  it.each(CON_CLAVE.map((i) => [EVENTOS[i]!, i] as const))('la de %s pide idempotencyKey en el evento', (_evento, i) => {
    expect(m.webhooks[i]!.query).toMatch(/\n {6}idempotencyKey\n {4}\}/)
  })

  it('exige Saleor 3.23 (idempotencyKey se añadió en 3.23)', () => {
    expect(m.requiredSaleorVersion).toBe('>=3.23.0')
  })

  it('la de inicio es la de wompi más lo que lee la guardia de segundo cobro (B-2820)', () => {
    const plana = (q: string) => q.replace(/\s+/g, ' ')
    const inicio = plana(m.webhooks[INICIO]!.query)
    expect(inicio).toContain('recipient { id }')
    expect(inicio).toContain(
      'transactions { id pspReference createdAt createdBy { __typename ... on App { id } } events { type pspReference createdBy { __typename ... on App { id } } } }',
    )
    // Todo lo que pide wompi sigue ahí: quitar lo añadido devuelve la query de wompi.
    const sinGuardia = inicio
      .replace(' recipient { id }', '')
      .replace(/ transactions \{ id pspReference createdAt createdBy \{ [^}]*\} \} events \{ type pspReference createdBy \{ [^}]*\} \} \} \}/, '')
    expect(sinGuardia).toBe(plana(queriesWompi[INICIO]!))
  })
})
