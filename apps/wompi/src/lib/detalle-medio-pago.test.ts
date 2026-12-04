import { describe, it, expect } from 'vitest'
import { conDetalleMedioPago, detalleMedioPago, diagnosticoVencimiento, entradaDetalleMedioPago } from './detalle-medio-pago.js'

/** Transacción de `GET /v1/transactions/{id}` con tarjeta, como la devuelve Wompi. */
const tarjeta = (extra: Record<string, unknown>) => ({
  id: 'wompi-1',
  payment_method_type: 'CARD',
  payment_method: { type: 'CARD', extra, installments: 1 },
})

const VISA_CREDITO = { brand: 'VISA', last_four: '4242', card_type: 'CREDIT', exp_month: '06', exp_year: '29', bin: '424242', card_holder: 'Ana Pérez' }

describe('detalleMedioPago (B-2862)', () => {
  it('tarjeta de crédito: CARD con nombre legible, marca, últimos 4 y vencimiento', () => {
    expect(detalleMedioPago(tarjeta(VISA_CREDITO))).toEqual({
      type: 'CARD',
      name: 'Visa crédito',
      brand: 'Visa',
      lastDigits: '4242',
      expMonth: 6,
      expYear: 2029,
    })
  })

  it('tarjeta débito Mastercard', () => {
    expect(detalleMedioPago(tarjeta({ brand: 'MASTERCARD', last_four: '5100', card_type: 'debit' }))).toEqual({
      type: 'CARD',
      name: 'Mastercard débito',
      brand: 'Mastercard',
      lastDigits: '5100',
    })
  })

  it('tarjeta sin datos en extra: CARD solo con nombre genérico', () => {
    expect(detalleMedioPago({ payment_method_type: 'CARD' })).toEqual({ type: 'CARD', name: 'Tarjeta' })
    expect(detalleMedioPago(tarjeta({}))).toEqual({ type: 'CARD', name: 'Tarjeta' })
  })

  it('omite los datos de tarjeta que no cumplen el esquema del fork en vez de romper la respuesta', () => {
    const d = detalleMedioPago(
      tarjeta({ brand: 'X'.repeat(80), last_four: '42424', card_type: 'PREPAID', exp_month: '13', exp_year: '1999' }),
    )
    expect(d).toMatchObject({ type: 'CARD' })
    expect(d).not.toHaveProperty('lastDigits')
    expect(d).not.toHaveProperty('expMonth')
    expect(d).not.toHaveProperty('expYear')
    expect((d as { brand?: string }).brand?.length ?? 0).toBeLessThanOrEqual(40)
    expect(d!.name.length).toBeLessThanOrEqual(256)
  })

  it('no acepta últimos dígitos no numéricos ni vencimientos no textuales/numéricos', () => {
    const d = detalleMedioPago(tarjeta({ last_four: '42a2', exp_month: { m: 1 }, exp_year: null }))
    expect(d).toEqual({ type: 'CARD', name: 'Tarjeta' })
  })

  it('acepta el año con 4 dígitos y el mes numérico', () => {
    expect(detalleMedioPago(tarjeta({ exp_month: 12, exp_year: '2031' }))).toMatchObject({ expMonth: 12, expYear: 2031 })
  })

  it.each([
    ['PSE', 'PSE'],
    ['NEQUI', 'Nequi'],
    ['BANCOLOMBIA_TRANSFER', 'Botón Bancolombia'],
    ['BANCOLOMBIA_QR', 'QR Bancolombia'],
    ['DAVIPLATA', 'Daviplata'],
  ])('%s → OTHER «%s»', (medio, nombre) => {
    expect(detalleMedioPago({ payment_method_type: medio, payment_method: { extra: { async_payment_url: 'x' } } })).toEqual({
      type: 'OTHER',
      name: nombre,
    })
  })

  it('tipo desconocido: OTHER con el valor saneado', () => {
    expect(detalleMedioPago({ payment_method_type: 'nuevo medio!' })).toEqual({ type: 'OTHER', name: 'NUEVOMEDIO' })
  })

  it('sin payment_method_type usa payment_method.type', () => {
    expect(detalleMedioPago({ payment_method: { type: 'NEQUI' } })).toEqual({ type: 'OTHER', name: 'Nequi' })
  })

  it.each([undefined, null, 'x', 7, {}, { payment_method_type: 12 }, { payment_method_type: '***' }])(
    'sin medio utilizable (%j) → undefined',
    (txn) => {
      expect(detalleMedioPago(txn)).toBeUndefined()
    },
  )
})

describe('entradaDetalleMedioPago — PaymentMethodDetailsInput de transactionEventReport', () => {
  it('tarjeta → { card }', () => {
    expect(entradaDetalleMedioPago(detalleMedioPago(tarjeta(VISA_CREDITO)))).toEqual({
      card: { name: 'Visa crédito', brand: 'Visa', lastDigits: '4242', expMonth: 6, expYear: 2029 },
    })
  })
  it('otro → { other: { name } }', () => {
    expect(entradaDetalleMedioPago(detalleMedioPago({ payment_method_type: 'PSE' }))).toEqual({ other: { name: 'PSE' } })
  })
  it('sin detalle → undefined (la variable no viaja)', () => {
    expect(entradaDetalleMedioPago(undefined)).toBeUndefined()
  })
})

describe('conDetalleMedioPago — fragmento para las respuestas de sesión', () => {
  it('con medio → { paymentMethodDetails }', () => {
    expect(conDetalleMedioPago({ payment_method_type: 'PSE' })).toEqual({ paymentMethodDetails: { type: 'OTHER', name: 'PSE' } })
  })
  it('sin medio → {} (la respuesta no cambia)', () => {
    expect(conDetalleMedioPago({ status: 'APPROVED' })).toEqual({})
  })
})

describe('diagnosticoVencimiento — solo forma y nombres de campos, nunca valores (B-2874)', () => {
  it('tarjeta con vencimiento completo → undefined (no hay nada que diagnosticar)', () => {
    expect(diagnosticoVencimiento(tarjeta(VISA_CREDITO))).toBeUndefined()
  })

  it('medio distinto de tarjeta (PSE) → undefined', () => {
    expect(diagnosticoVencimiento({ payment_method_type: 'PSE', payment_method: { extra: {} } })).toBeUndefined()
  })

  it.each([undefined, null, {}, { payment_method_type: '***' }])('sin medio (%j) → undefined', (txn) => {
    expect(diagnosticoVencimiento(txn)).toBeUndefined()
  })

  it('tarjeta sin exp_month/exp_year → claves de extra ordenadas y «ausente»', () => {
    expect(diagnosticoVencimiento(tarjeta({ last_four: '5100', brand: 'MASTERCARD', card_type: 'CREDIT' }))).toEqual({
      clavesExtra: ['brand', 'card_type', 'last_four'],
      expMonth: 'ausente',
      expYear: 'ausente',
    })
  })

  it('tarjeta sin extra → clavesExtra vacío', () => {
    expect(diagnosticoVencimiento({ payment_method_type: 'CARD' })).toEqual({
      clavesExtra: [],
      expMonth: 'ausente',
      expYear: 'ausente',
    })
  })

  it.each([
    [{ exp_month: '06', exp_year: '2029/12' }, 'texto:2', 'texto-no-numerico:7'],
    [{ exp_month: 13, exp_year: '29' }, 'numero', 'texto:2'],
    [{ exp_month: '13', exp_year: 1999 }, 'texto:2', 'numero'],
    [{ exp_month: null, exp_year: { y: 2029 } }, 'otro', 'otro'],
    [{ exp_month: '', exp_year: true }, 'texto-no-numerico:0', 'otro'],
  ])('describe la forma del valor crudo: %j → %s / %s', (extra, mesForma, anioForma) => {
    expect(diagnosticoVencimiento(tarjeta(extra))).toMatchObject({ expMonth: mesForma, expYear: anioForma })
  })

  it('basta con que falte uno de los dos para diagnosticar', () => {
    expect(diagnosticoVencimiento(tarjeta({ exp_month: '06' }))).toEqual({
      clavesExtra: ['exp_month'],
      expMonth: 'texto:2',
      expYear: 'ausente',
    })
  })

  it('descarta las claves con caracteres raros o demasiado largas y limita a 30', () => {
    const extra: Record<string, unknown> = { 'clave rara': 1, 'ñandú': 1, ['x'.repeat(41)]: 1, ok_1: 1 }
    for (let i = 0; i < 40; i++) extra[`k${String(i).padStart(2, '0')}`] = i
    const d = diagnosticoVencimiento(tarjeta(extra))!
    expect(d.clavesExtra).toHaveLength(30)
    expect(d.clavesExtra).not.toContain('clave rara')
    expect(d.clavesExtra).not.toContain('ñandú')
    expect(d.clavesExtra.every((c) => /^[A-Za-z0-9_]{1,40}$/.test(c))).toBe(true)
    expect(d.clavesExtra).toEqual([...d.clavesExtra].sort())
  })

  it('ningún valor de la transacción aparece en el resultado serializado', () => {
    const extra = { ...VISA_CREDITO, exp_month: 'junio', exp_year: '2029/12', card_holder: 'Ana Pérez', bin: '424242' }
    const serializado = JSON.stringify(diagnosticoVencimiento(tarjeta(extra)))
    for (const valor of ['Ana Pérez', '424242', '4242', 'junio', '2029/12', 'VISA', 'CREDIT']) {
      expect(serializado).not.toContain(valor)
    }
  })
})
