import { describe, expect, it } from 'vitest'
import { MENSAJE_NO_DISPONIBLE, importeDelEvento, respuestaFallo, respuestaGatewayNoDisponible } from './respuestas.js'

describe('respuestas fijas', () => {
  it('fallo con el importe del evento y el mensaje fijo', () => {
    expect(respuestaFallo('REFUND_FAILURE', { action: { amount: 3000 } })).toEqual({
      result: 'REFUND_FAILURE',
      amount: 3000,
      pspReference: expect.stringMatching(/^sin-psp:reembolso-fallido:[0-9a-f-]{36}$/),
      message: MENSAJE_NO_DISPONIBLE,
    })
  })

  it('B-2877: REFUND/CANCEL_FAILURE llevan una referencia sintética única; CHARGE_FAILURE no (guardia de segundo cobro)', () => {
    const cuerpo = { transaction: { id: 'T', pspReference: 'pref-1' }, action: { amount: 3000 } }
    const a = respuestaFallo('CANCEL_FAILURE', cuerpo)
    const b = respuestaFallo('CANCEL_FAILURE', { ...cuerpo, action: { amount: 4000 } })
    expect(a.pspReference).toMatch(/^pref-1:anulacion-fallida:[0-9a-f-]{36}$/)
    expect(b.pspReference).toMatch(/^pref-1:anulacion-fallida:[0-9a-f-]{36}$/)
    expect(a.pspReference).not.toBe(b.pspReference)
    expect(respuestaFallo('REFUND_FAILURE', cuerpo).pspReference).toMatch(/^pref-1:reembolso-fallido:/)
    expect(respuestaFallo('CHARGE_FAILURE', cuerpo)).not.toHaveProperty('pspReference')
  })

  it('sin importe válido en el evento lo omite, no lo inventa', () => {
    expect(respuestaFallo('CHARGE_FAILURE', { action: { amount: '3000' } })).toEqual({
      result: 'CHARGE_FAILURE',
      message: MENSAJE_NO_DISPONIBLE,
    })
    for (const c of [undefined, null, {}, { action: null }, { action: { amount: Number.NaN } }]) expect(importeDelEvento(c)).toBeUndefined()
  })

  it('el mensaje es fijo y no depende del payload', () => {
    expect(respuestaFallo('CANCEL_FAILURE', { action: { amount: 1 }, message: 'inyectado' }).message).toBe(
      'Mercado Pago no está disponible',
    )
  })

  it('gateway: no disponible, sin llave pública', () => {
    expect(respuestaGatewayNoDisponible()).toEqual({ data: { disponible: false } })
  })
})
