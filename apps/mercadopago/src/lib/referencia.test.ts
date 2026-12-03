import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { referenciaParaMercadoPago, transactionIdDesdeReferencia } from './referencia.js'

const idGlobal = (sufijo: string) => Buffer.from(`TransactionItem:${sufijo}`).toString('base64')
const UUID = '5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f'
const ID = idGlobal(UUID)

/** La regla de `external_reference` de Mercado Pago (ver docs/mercadopago-estados.md). */
const REGLA_MP = /^[A-Za-z0-9_-]{1,64}$/

describe('referenciaParaMercadoPago (B-2820)', () => {
  it('el id global de Saleor mide 72 caracteres: no cabe crudo ni en base64url en los 64 de MP', () => {
    expect(ID).toHaveLength(72)
    expect(Buffer.from(ID).toString('base64url').length).toBeGreaterThan(64)
  })

  it('codifica el UUID con prefijo propio y cumple la regla de MP', () => {
    const ref = referenciaParaMercadoPago(ID)
    expect(ref).toBe(`saleor-${UUID}`)
    expect(ref).toMatch(REGLA_MP)
  })

  it('ida y vuelta: la inversa devuelve EXACTAMENTE el id global (200 UUID aleatorios)', () => {
    for (let i = 0; i < 200; i++) {
      const id = idGlobal(randomUUID())
      const ref = referenciaParaMercadoPago(id)
      expect(ref).toMatch(REGLA_MP)
      expect(transactionIdDesdeReferencia(ref)).toBe(id)
    }
  })

  it('id de transacción anterior a 3.13 (entero) también hace ida y vuelta', () => {
    const id = idGlobal('123')
    expect(transactionIdDesdeReferencia(referenciaParaMercadoPago(id))).toBe(id)
  })

  it.each([
    ['vacío', ''],
    ['no es base64 de TransactionItem', Buffer.from('Checkout:1').toString('base64')],
    ['sufijo vacío', idGlobal('')],
    ['sufijo con caracteres fuera de la regla', idGlobal('a b')],
    ['base64 no canónico (sin relleno)', ID.replace(/=+$/, '')],
    ['sufijo demasiado largo', idGlobal('x'.repeat(60))],
  ])('lanza si el id no es un id global canónico de transacción: %s', (_t, id) => {
    expect(() => referenciaParaMercadoPago(id)).toThrow(TypeError)
  })
})

describe('transactionIdDesdeReferencia: nunca lanza', () => {
  it.each([undefined, null, 42, '', 'saleor-', 'otra-integracion-123', `SALEOR-${UUID}`, 'saleor-a b', 'saleor-' + 'x'.repeat(60)])(
    'devuelve undefined ante %j',
    (ref) => {
      expect(transactionIdDesdeReferencia(ref)).toBeUndefined()
    },
  )
})
