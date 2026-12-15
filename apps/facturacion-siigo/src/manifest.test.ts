import { describe, expect, it } from 'vitest'
import { webhooksSincronos } from '@licona/webhook-utils'
import { RUTA_WEBHOOK_ORDER_FULLY_PAID, RUTA_WEBHOOK_ORDER_REFUNDED, construirManifiesto } from './manifest.js'

describe('manifiesto de facturacion-siigo', () => {
  const m = construirManifiesto('https://facturacion.example.com')

  it('identidad de la App', () => {
    expect(m.id).toBe('app.licona.facturacion-siigo')
    expect(m.name).toBe('Facturación electrónica (Siigo)')
  })

  it('pide solo MANAGE_ORDERS', () => {
    expect(m.permissions).toEqual(['MANAGE_ORDERS'])
  })

  it('dos webhooks ASÍNCRONOS: ORDER_FULLY_PAID y ORDER_REFUNDED (no hay plazo síncrono que cumplir)', () => {
    expect(m.webhooks).toHaveLength(2)
    expect(m.webhooks.map((w) => w.asyncEvents)).toEqual([['ORDER_FULLY_PAID'], ['ORDER_REFUNDED']])
    expect(m.webhooks[0]).not.toHaveProperty('syncEvents')
    expect(webhooksSincronos(m.webhooks)).toEqual([])
  })

  it('las subscriptions solo piden el id del pedido (nada de datos personales)', () => {
    const q = m.webhooks.map((w) => w.query.replace(/\s+/g, ' '))
    expect(q[0]).toContain('... on OrderFullyPaid { order { id } }')
    expect(q[1]).toContain('... on OrderRefunded { order { id } }')
  })

  it('el targetUrl apunta a la ruta registrada en index.ts', () => {
    expect(m.webhooks[0].targetUrl.endsWith(RUTA_WEBHOOK_ORDER_FULLY_PAID)).toBe(true)
    expect(m.webhooks[1].targetUrl.endsWith(RUTA_WEBHOOK_ORDER_REFUNDED)).toBe(true)
  })
})
