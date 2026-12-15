import { describe, expect, it } from 'vitest'
import { CLAVE_DOCUMENTO, digitoVerificacionNit, leerDocumentoCliente } from './documento-cliente.js'

const j = (o: unknown) => JSON.stringify(o)

describe('digitoVerificacionNit', () => {
  it.each([
    ['800197268', '4'],
    ['890903938', '8'],
    ['860034313', '7'],
    ['900123456', '8'],
  ])('NIT %s → %s', (base, dv) => {
    expect(digitoVerificacionNit(base)).toBe(dv)
  })
})

describe('leerDocumentoCliente', () => {
  it('la clave es la acordada con el storefront', () => {
    expect(CLAVE_DOCUMENTO).toBe('facturacion.documento')
  })

  it('CC y CE válidos', () => {
    expect(leerDocumentoCliente(j({ tipo: 'CC', numero: '1020304050' }))).toEqual({ tipo: 'CC', numero: '1020304050' })
    expect(leerDocumentoCliente(j({ tipo: 'CE', numero: '123456' }))).toEqual({ tipo: 'CE', numero: '123456' })
  })

  it('NIT válido con su DV', () => {
    expect(leerDocumentoCliente(j({ tipo: 'NIT', numero: '900123456', dv: '8' }))).toEqual({ tipo: 'NIT', numero: '900123456', dv: '8' })
  })

  it.each([
    ['NIT con DV incorrecto', j({ tipo: 'NIT', numero: '900123456', dv: '7' })],
    ['NIT sin DV', j({ tipo: 'NIT', numero: '900123456' })],
    ['NIT con DV de dos dígitos', j({ tipo: 'NIT', numero: '900123456', dv: '08' })],
    ['NIT con DV numérico', j({ tipo: 'NIT', numero: '900123456', dv: 8 })],
    ['JSON roto', '{"tipo":'],
    ['no es objeto (número)', '123'],
    ['no es objeto (arreglo)', '[]'],
    ['null', 'null'],
    ['tipo desconocido', j({ tipo: 'TI', numero: '1020304050' })],
    ['sin tipo', j({ numero: '1020304050' })],
    ['cero inicial', j({ tipo: 'CC', numero: '0102030405' })],
    ['no solo dígitos', j({ tipo: 'CC', numero: '10203a4050' })],
    ['número como número JSON', j({ tipo: 'CC', numero: 1020304050 })],
    ['CC demasiado corta', j({ tipo: 'CC', numero: '123' })],
    ['CC demasiado larga', j({ tipo: 'CC', numero: '12345678901' })],
    ['NIT base demasiado corta', j({ tipo: 'NIT', numero: '1234', dv: '0' })],
    ['NIT base demasiado larga', j({ tipo: 'NIT', numero: '12345678901', dv: '0' })],
  ])('%s → null', (_t, crudo) => {
    expect(leerDocumentoCliente(crudo)).toBeNull()
  })
})
