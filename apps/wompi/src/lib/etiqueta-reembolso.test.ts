import { describe, it, expect } from 'vitest'
import { etiquetaReembolso, ETIQUETA_POR_DEFECTO, MAX_LARGO_ETIQUETA } from './etiqueta-reembolso.js'

describe('etiquetaReembolso — references del POST /refunds (B-2856)', () => {
  it('usa la etiqueta de Saleor saneada a [A-Za-z0-9_-]', () => {
    expect(etiquetaReembolso('VHJhbnNhY3Rpb24=', 'tx-1')).toBe('VHJhbnNhY3Rpb24')
  })
  it('recorta de forma determinista a los últimos 40 caracteres', () => {
    const id = 'VHJhbnNhY3Rpb25JdGVtOjAxOTM4ZjQ1LWE0YjUtNzAwMC04MDAwLTEyMzQ1Njc4OWFiYw=='
    const e = etiquetaReembolso(id, 'tx-1')
    expect(e).toHaveLength(MAX_LARGO_ETIQUETA)
    expect(e).toBe(id.replace(/=/g, '').slice(-40))
    expect(etiquetaReembolso(id, 'tx-1')).toBe(e)
  })
  it('sin etiqueta usa el transaction_id de Wompi saneado', () => {
    expect(etiquetaReembolso(undefined, '12084641-1791286722-99200')).toBe('12084641-1791286722-99200')
    expect(etiquetaReembolso('==/ ', 'tx:1')).toBe('tx1')
  })
  it('si todo queda vacío usa un valor fijo no personal', () => {
    expect(etiquetaReembolso('', '::')).toBe(ETIQUETA_POR_DEFECTO)
  })
})
