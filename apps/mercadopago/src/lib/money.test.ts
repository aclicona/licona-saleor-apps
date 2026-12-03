import { describe, expect, it } from 'vitest'
import { ImporteInvalido, pesosCop, pesosCopDesdeSaleor } from './money.js'

describe('pesosCop', () => {
  it.each([1, 3000, 120000, 99_999_999])('acepta %d COP entero', (v) => {
    expect(pesosCop(v, 'COP')).toBe(v)
  })

  it.each([120000.004, 19.99, 0.5])('lanza ante decimales (%d)', (v) => {
    expect(() => pesosCop(v, 'COP')).toThrow(ImporteInvalido)
  })

  it.each(['USD', 'cop', '', undefined, null])('lanza ante moneda distinta de COP (%j)', (m) => {
    expect(() => pesosCop(1000, m)).toThrow(/solo COP/)
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000', null, undefined])('lanza ante importe inválido (%j)', (v) => {
    expect(() => pesosCop(v, 'COP')).toThrow(ImporteInvalido)
  })
})

describe('pesosCopDesdeSaleor (B-2820): ruido decimal de Saleor', () => {
  it.each([
    [120000, 120000],
    [120000.004, 120000],
    [119999.996, 120000],
    [3000.001, 3000],
    [1, 1],
  ])('redondea %d a %d pesos enteros (residuo de menos de medio centavo)', (entrada, esperado) => {
    expect(pesosCopDesdeSaleor(entrada, 'COP')).toBe(esperado)
  })

  it.each([120000.5, 19.99, 120000.01, 120000.005, 0.5, 100.25])('lanza ante decimales reales (%d): no se redondea dinero', (v) => {
    expect(() => pesosCopDesdeSaleor(v, 'COP')).toThrow(ImporteInvalido)
  })

  it.each([0, 0.004, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000', null, undefined])('lanza ante importe inválido o que redondea a 0 (%j)', (v) => {
    expect(() => pesosCopDesdeSaleor(v, 'COP')).toThrow(ImporteInvalido)
  })

  it('lanza ante moneda distinta de COP', () => {
    expect(() => pesosCopDesdeSaleor(1000, 'USD')).toThrow(/solo COP/)
  })

  it('el resultado siempre pasa la validación estricta de pesosCop (la que usa el cliente)', () => {
    for (const v of [120000.004, 119999.996, 7.003]) expect(pesosCop(pesosCopDesdeSaleor(v, 'COP'), 'COP')).toBe(Math.round(v))
  })
})
