import { describe, expect, it } from 'vitest'
import { pagoDeReferenciaSinId, referenciaReembolsoSinId } from './referencia-reembolso.js'

describe('referencia de un reembolso sin id (B-2822, como B-1071/B-1077 de wompi)', () => {
  const CLAVE = '0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a'

  it('ida y vuelta: del pspReference sin id se recupera el id del pago', () => {
    const psp = referenciaReembolsoSinId('1234567890', CLAVE)
    expect(psp).toBe(`1234567890:reembolso-sin-id:${CLAVE}`)
    expect(pagoDeReferenciaSinId(psp)).toBe('1234567890')
  })

  it.each(['1234567890', '99', '', 'abc:reembolso-sin-id:x', '12:reembolso-sin-id:', ':reembolso-sin-id:x', 'sin-cobro:saleor-x'])(
    '%s no es una referencia sin id',
    (psp) => {
      expect(pagoDeReferenciaSinId(psp)).toBeUndefined()
    },
  )

  it('un id de pago inválido lanza al construirla', () => {
    expect(() => referenciaReembolsoSinId('12a', CLAVE)).toThrow(TypeError)
  })
})
