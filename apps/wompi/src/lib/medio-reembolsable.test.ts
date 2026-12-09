import { describe, it, expect } from 'vitest'
import { clasificarMedio, descripcionMedio, mensajeMedioNoReembolsable } from './medio-reembolsable.js'

const txn = (payment_method_type: unknown, card_type?: unknown) => ({
  id: 'p1',
  payment_method_type,
  payment_method: { extra: { card_type } },
})

describe('clasificarMedio (B-2686)', () => {
  it.each([
    ['PSE', undefined, 'no_reembolsable'],
    ['NEQUI', undefined, 'no_reembolsable'],
    ['CARD', 'DEBIT', 'no_reembolsable'],
    ['CARD', 'Debit', 'no_reembolsable'],
    ['CARD', 'CREDIT', 'credito'],
    ['CARD', 'credit', 'credito'],
    ['CARD', undefined, 'desconocido'],
    ['CARD', 'OTRO', 'desconocido'],
    [undefined, 'DEBIT', 'desconocido'],
    [42, undefined, 'desconocido'],
    ['***', undefined, 'desconocido'],
  ])('medio %s / tarjeta %s -> %s', (medio, tarjeta, veredicto) => {
    expect(clasificarMedio(txn(medio, tarjeta), 'p1').veredicto).toBe(veredicto)
  })

  it.each([null, undefined, 'texto', {}, { id: 'otro', payment_method_type: 'PSE' }])(
    'forma que no corresponde (%j) -> desconocido',
    (valor) => {
      expect(clasificarMedio(valor, 'p1')).toEqual({ veredicto: 'desconocido', desembolsada: false })
    },
  )

  it('desembolsada solo si disbursement no es nulo', () => {
    expect(clasificarMedio({ ...txn('CARD'), disbursement: null }, 'p1').desembolsada).toBe(false)
    expect(clasificarMedio({ ...txn('CARD'), disbursement: {} }, 'p1').desembolsada).toBe(true)
  })

  it('acota un medio desconocido a 30 caracteres de [A-Z0-9_]', () => {
    const { medio } = clasificarMedio(txn(`ab-<c>${'x'.repeat(100)}`), 'p1')
    expect(medio).toBe(`ABC${'X'.repeat(27)}`)
  })
})

describe('mensajeMedioNoReembolsable (B-2686)', () => {
  it.each([
    ['PSE', 'PSE'],
    ['NEQUI', 'Nequi'],
    ['BANCOLOMBIA_TRANSFER', 'Botón Bancolombia'],
    ['BANCOLOMBIA_QR', 'QR Bancolombia'],
    ['CARD', 'tarjeta débito'],
    ['DAVIPLATA', 'DAVIPLATA'],
  ])('%s -> «%s»', (medio, nombre) => {
    expect(mensajeMedioNoReembolsable({ medio })).toContain(`los pagos con ${nombre}: solo`)
  })
})

describe('descripcionMedio y marca (B-2686)', () => {
  const tarjeta = (extra: Record<string, unknown>, medio = 'CARD') => ({
    id: 'p1',
    payment_method_type: medio,
    payment_method: { extra },
  })
  it.each([
    [tarjeta({ card_type: 'CREDIT', brand: 'MASTERCARD' }), 'tarjeta de crédito Mastercard'],
    [tarjeta({ card_type: 'CREDIT', brand: 'AMERICAN_EXPRESS' }), 'tarjeta de crédito American Express'],
    [tarjeta({ card_type: 'CREDIT' }), 'tarjeta de crédito'],
    [tarjeta({ brand: 'VISA' }), 'tarjeta Visa'],
    [tarjeta({}), 'tarjeta'],
    [tarjeta({ card_type: 'CREDIT', brand: 42 }), 'tarjeta de crédito'],
  ])('%j -> %s', (transaccion, esperado) => {
    expect(descripcionMedio(clasificarMedio(transaccion, 'p1'))).toBe(esperado)
  })
  it('medio desconocido o ajeno a la tarjeta: sin descripción (no se inventa)', () => {
    expect(descripcionMedio({ veredicto: 'desconocido' })).toBeUndefined()
    expect(descripcionMedio(clasificarMedio(tarjeta({}, 'PSE'), 'p1'))).toBeUndefined()
  })
})
