import { describe, expect, it } from 'vitest'
import { webhooksSincronos } from '@licona/webhook-utils'
import { RUTA_WEBHOOK_ORDER_FULLY_PAID, construirManifiesto } from './manifest.js'

describe('manifiesto de facturacion-siigo', () => {
  const m = construirManifiesto('https://facturacion.example.com')

  it('identidad de la App', () => {
    expect(m.id).toBe('app.licona.facturacion-siigo')
    expect(m.name).toBe('Facturación electrónica (Siigo)')
  })

  it('pide solo MANAGE_ORDERS', () => {
    expect(m.permissions).toEqual(['MANAGE_ORDERS'])
  })

  it('un único webhook ASÍNCRONO de ORDER_FULLY_PAID (no hay plazo síncrono que cumplir)', () => {
    expect(m.webhooks).toHaveLength(1)
    expect(m.webhooks[0].asyncEvents).toEqual(['ORDER_FULLY_PAID'])
    expect(m.webhooks[0]).not.toHaveProperty('syncEvents')
    expect(webhooksSincronos(m.webhooks)).toEqual([])
  })

  it('la subscription solo pide el id del pedido (nada de datos personales)', () => {
    const q = m.webhooks[0].query.replace(/\s+/g, ' ')
    expect(q).toContain('... on OrderFullyPaid { order { id } }')
  })

  it('el targetUrl apunta a la ruta registrada en index.ts', () => {
    expect(m.webhooks[0].targetUrl.endsWith(RUTA_WEBHOOK_ORDER_FULLY_PAID)).toBe(true)
  })
})
