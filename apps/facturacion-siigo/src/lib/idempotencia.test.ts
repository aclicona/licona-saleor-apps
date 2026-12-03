import { describe, expect, it } from 'vitest'
import { CLAVE_MARCA, ESTADOS, decidirEmision, leerMarca, type MotivoNoEmitir } from './idempotencia.js'

const marca = (o: Record<string, unknown>) => JSON.stringify(o)

describe('decidirEmision — tabla completa', () => {
  it('la clave de la marca es facturacion.siigo', () => {
    expect(CLAVE_MARCA).toBe('facturacion.siigo')
  })

  it.each([undefined, null, '', '   '])('sin marca (%j) → emitir', (cruda) => {
    expect(decidirEmision(cruda)).toEqual({ emitir: true, marca: null })
  })

  it('pendiente → emitir, conservando la marca (intentos previos)', () => {
    expect(decidirEmision(marca({ estado: 'pendiente', intentos: 2 }))).toEqual({
      emitir: true,
      marca: { estado: 'pendiente', intentos: 2 },
    })
  })

  it.each<[string, MotivoNoEmitir]>([
    ['emitida', 'ya_emitida'],
    ['en_curso', 'emision_en_curso'],
    ['revision_humana', 'requiere_revision_humana'],
    ['error', 'error_previo'],
  ])('%s → NO emitir (%s)', (estado, motivo) => {
    const d = decidirEmision(marca({ estado, intentos: 1 }))
    expect(d).toEqual({ emitir: false, motivo, marca: { estado, intentos: 1 } })
  })

  it('cubre todos los estados declarados (ninguno queda sin decisión)', () => {
    for (const estado of ESTADOS) {
      const d = decidirEmision(marca({ estado, intentos: 0 }))
      expect(d.emitir).toBe(estado === 'pendiente')
    }
  })

  it('emitida conserva siigoId, nombre e intentoEn', () => {
    const completa = { estado: 'emitida', siigoId: 'abc-123', nombre: 'FV-1-77', intentoEn: '2026-12-02T10:00:00-05:00', intentos: 1 }
    expect(decidirEmision(marca(completa))).toEqual({ emitir: false, motivo: 'ya_emitida', marca: completa })
  })

  it('en_curso conserva el nonce; sin nonce (marca vieja) sigue siendo válida', () => {
    const conNonce = { estado: 'en_curso', intentos: 1, nonce: 'n-1' }
    expect(leerMarca(marca(conNonce))).toEqual({ tipo: 'valida', marca: conNonce })
    expect(leerMarca(marca({ estado: 'en_curso', intentos: 1 }))).toEqual({ tipo: 'valida', marca: { estado: 'en_curso', intentos: 1 } })
  })

  it('error conserva el código del fallo (parte 3)', () => {
    const conCodigo = { estado: 'error', intentos: 1, codigo: 'mapeo:sku_ausente' }
    expect(decidirEmision(marca(conCodigo))).toEqual({ emitir: false, motivo: 'error_previo', marca: conCodigo })
  })

  it.each([
    ['JSON corrupto', '{"estado": "emitida"'],
    ['texto plano', 'emitida'],
    ['un array', '[]'],
    ['null literal', 'null'],
    ['un número', '42'],
    ['estado desconocido', marca({ estado: 'anulada', intentos: 0 })],
    ['estado en mayúsculas', marca({ estado: 'EMITIDA', intentos: 1 })],
    ['sin estado', marca({ intentos: 0 })],
    ['sin intentos', marca({ estado: 'pendiente' })],
    ['intentos negativos', marca({ estado: 'pendiente', intentos: -1 })],
    ['intentos no enteros', marca({ estado: 'pendiente', intentos: 1.5 })],
    ['intentos como texto', marca({ estado: 'pendiente', intentos: '1' })],
    ['siigoId no textual', marca({ estado: 'pendiente', intentos: 0, siigoId: 5 })],
    ['nombre no textual', marca({ estado: 'pendiente', intentos: 0, nombre: {} })],
    ['intentoEn no textual', marca({ estado: 'pendiente', intentos: 0, intentoEn: 1 })],
    ['codigo no textual', marca({ estado: 'error', intentos: 1, codigo: 7 })],
    ['nonce no textual', marca({ estado: 'en_curso', intentos: 1, nonce: 7 })],
  ])('marca ilegible (%s) → revision_humana, NUNCA emitir', (_t, cruda) => {
    expect(decidirEmision(cruda)).toEqual({
      emitir: false,
      motivo: 'marca_ilegible',
      marca: { estado: 'revision_humana', intentos: 0 },
    })
  })
})

describe('leerMarca', () => {
  it('nunca lanza, ni con entradas absurdas', () => {
    for (const cruda of ['{', '}{', '\u0000', 'x'.repeat(100_000), '{"__proto__": {"estado": "pendiente"}}']) {
      expect(() => leerMarca(cruda)).not.toThrow()
    }
  })

  it('ignora campos extra sin perder los conocidos', () => {
    expect(leerMarca(marca({ estado: 'pendiente', intentos: 0, otro: 'x' }))).toEqual({
      tipo: 'valida',
      marca: { estado: 'pendiente', intentos: 0 },
    })
  })
})
