import { describe, expect, it } from 'vitest'
import { clasificarMedio, mensajeMedioNoReembolsable } from './medio-reembolsable.js'

describe('clasificarMedio (B-2822, patrón B-2686 de wompi)', () => {
  it.each([
    ['ticket', 'efectivo'],
    ['bank_transfer', 'PSE'],
    ['atm', 'cajero'],
  ])('%s → no reembolsable por API (%s)', (payment_type_id) => {
    expect(clasificarMedio({ payment_type_id }).veredicto).toBe('no_reembolsable')
  })

  it.each(['credit_card', 'debit_card', 'prepaid_card', 'account_money', 'digital_wallet'])('%s → se intenta por API', (payment_type_id) => {
    expect(clasificarMedio({ payment_type_id }).veredicto).toBe('reembolsable')
  })

  it.each([undefined, null, '', 42, 'TICKET', 'algo_nuevo'])('sin evidencia positiva (%s) → desconocido: se intenta', (payment_type_id) => {
    expect(clasificarMedio({ payment_type_id }).veredicto).toBe('desconocido')
  })

  it('no confunde un valor del prototipo con un medio', () => {
    expect(clasificarMedio({ payment_type_id: 'constructor' }).veredicto).toBe('desconocido')
  })

  it('el mensaje nombra el medio, dice que no se movió dinero y qué hacer', () => {
    const m = mensajeMedioNoReembolsable(clasificarMedio({ payment_type_id: 'bank_transfer' }))
    expect(m).toMatch(/PSE/)
    expect(m).toMatch(/No se pidió nada a Mercado Pago/)
    expect(m).toMatch(/devolución manual/)
    expect(mensajeMedioNoReembolsable(clasificarMedio({ payment_type_id: 'ticket' }))).toMatch(/efectivo/)
  })
})
