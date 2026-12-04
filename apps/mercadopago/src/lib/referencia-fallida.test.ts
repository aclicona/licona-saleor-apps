import { describe, expect, it } from 'vitest'
import { SEPARADOR_ANULACION_FALLIDA, SEPARADOR_REEMBOLSO_FALLIDO, esReferenciaFallida, referenciaFallida } from './referencia-fallida.js'
import { pagoDeReferenciaSinId } from './referencia-reembolso.js'

describe('referencia sintética de un *_FAILURE sin nada creado en Mercado Pago (B-2877, gemela de B-2863 de wompi)', () => {
  const cuerpo = (pspReference: unknown) => ({ transaction: { id: 'T', pspReference }, action: { amount: 1000 } })

  it('REFUND_FAILURE: <psp de la transacción>:reembolso-fallido:<uuid>, única por llamada', () => {
    const a = referenciaFallida('REFUND_FAILURE', cuerpo('1234567890'))
    expect(SEPARADOR_REEMBOLSO_FALLIDO).toBe(':reembolso-fallido:')
    expect(a).toMatch(/^1234567890:reembolso-fallido:[0-9a-f-]{36}$/)
    expect(a).not.toBe(referenciaFallida('REFUND_FAILURE', cuerpo('1234567890')))
  })

  it('CANCEL_FAILURE: <psp>:anulacion-fallida:<uuid>', () => {
    expect(SEPARADOR_ANULACION_FALLIDA).toBe(':anulacion-fallida:')
    expect(referenciaFallida('CANCEL_FAILURE', cuerpo('pref-1'))).toMatch(/^pref-1:anulacion-fallida:[0-9a-f-]{36}$/)
  })

  it.each([[''], [undefined], [42], [null]])('psp %j de la transacción → prefijo sin-psp', (psp) => {
    expect(referenciaFallida('REFUND_FAILURE', cuerpo(psp))).toMatch(/^sin-psp:reembolso-fallido:[0-9a-f-]{36}$/)
    expect(referenciaFallida('CANCEL_FAILURE', undefined)).toMatch(/^sin-psp:anulacion-fallida:[0-9a-f-]{36}$/)
  })

  it('esReferenciaFallida reconoce ambas; no es una referencia sin id ni un id de pago', () => {
    const r = referenciaFallida('REFUND_FAILURE', cuerpo('1234567890'))
    expect(esReferenciaFallida(r)).toBe(true)
    expect(esReferenciaFallida(referenciaFallida('CANCEL_FAILURE', cuerpo('pref-1')))).toBe(true)
    expect(pagoDeReferenciaSinId(r)).toBeUndefined()
    for (const psp of ['1234567890', '1234567890:reembolso-sin-id:x', 'sin-cobro:saleor-x', null, 7]) expect(esReferenciaFallida(psp)).toBe(false)
  })
})
