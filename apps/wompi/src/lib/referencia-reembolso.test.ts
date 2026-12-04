import { describe, it, expect } from 'vitest'
import {
  SEPARADOR_ANULACION_FALLIDA,
  SEPARADOR_REEMBOLSO_FALLIDO,
  SEPARADOR_REEMBOLSO_SIN_ID,
  esReferenciaFallida,
  esReferenciaSinId,
  referenciaAnulacionFallida,
  referenciaReembolsoFallido,
} from './referencia-reembolso.js'

describe('esReferenciaSinId', () => {
  it('reconoce la referencia provisional que arma transaction-refund', () => {
    expect(esReferenciaSinId(`12084641-1791286722-99200${SEPARADOR_REEMBOLSO_SIN_ID}0b1c2d3e`)).toBe(true)
  })
  it('un id de reembolso de Wompi no es sin-id', () => {
    expect(esReferenciaSinId('123456')).toBe(false)
    expect(esReferenciaSinId('12084641-1791286722-99200')).toBe(false)
  })
})

describe('referencia de reembolso fallido sin reembolso en Wompi (B-2863)', () => {
  it('arma <pspTx>:reembolso-fallido:<uuid>, única por llamada', () => {
    const a = referenciaReembolsoFallido('12084641-1791286722-99200')
    const b = referenciaReembolsoFallido('12084641-1791286722-99200')
    expect(a).toMatch(/^12084641-1791286722-99200:reembolso-fallido:[0-9a-f-]{36}$/)
    expect(a).not.toBe(b)
  })
  it('sin psp de la transacción usa el prefijo sin-psp', () => {
    expect(referenciaReembolsoFallido('')).toMatch(/^sin-psp:reembolso-fallido:[0-9a-f-]{36}$/)
    expect(referenciaReembolsoFallido(undefined)).toMatch(/^sin-psp:reembolso-fallido:[0-9a-f-]{36}$/)
  })
  it('esReferenciaFallida reconoce solo ese formato', () => {
    expect(SEPARADOR_REEMBOLSO_FALLIDO).toBe(':reembolso-fallido:')
    expect(esReferenciaFallida(referenciaReembolsoFallido('tx-1'))).toBe(true)
    expect(esReferenciaFallida('30954')).toBe(false)
    expect(esReferenciaFallida(`tx-1${SEPARADOR_REEMBOLSO_SIN_ID}abc`)).toBe(false)
    expect(esReferenciaSinId(referenciaReembolsoFallido('tx-1'))).toBe(false)
  })
})

describe('referencia de anulación fallida (B-2877)', () => {
  it('arma <pspTx>:anulacion-fallida:<uuid>, única por llamada; sin psp usa sin-psp', () => {
    const a = referenciaAnulacionFallida('12084641-1791286722-99200')
    expect(a).toMatch(/^12084641-1791286722-99200:anulacion-fallida:[0-9a-f-]{36}$/)
    expect(a).not.toBe(referenciaAnulacionFallida('12084641-1791286722-99200'))
    expect(referenciaAnulacionFallida('')).toMatch(/^sin-psp:anulacion-fallida:[0-9a-f-]{36}$/)
  })
  it('esReferenciaFallida también la reconoce; no es sin-id', () => {
    expect(SEPARADOR_ANULACION_FALLIDA).toBe(':anulacion-fallida:')
    expect(esReferenciaFallida(referenciaAnulacionFallida('tx-1'))).toBe(true)
    expect(esReferenciaSinId(referenciaAnulacionFallida('tx-1'))).toBe(false)
  })
})
