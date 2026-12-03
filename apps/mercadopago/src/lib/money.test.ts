import { describe, expect, it } from 'vitest'
import { ImporteInvalido, pesosCop } from './money.js'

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
