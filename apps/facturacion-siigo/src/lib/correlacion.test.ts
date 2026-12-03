import { describe, it, expect } from 'vitest'
import { LONGITUD_MAXIMA_VALOR, camposDeCorrelacion } from './correlacion.js'

describe('camposDeCorrelacion (facturacion-siigo)', () => {
  it('extrae orderId con el nombre canónico', () => {
    expect(camposDeCorrelacion({ order: { id: 'T3JkZXI6MQ==' } })).toEqual({ orderId: 'T3JkZXI6MQ==' })
  })

  it.each([undefined, null, 'texto', 42, {}, { order: null }, { order: {} }, { order: { id: 7 } }, { order: { id: '  ' } }])(
    'nunca lanza y no devuelve campos con %j',
    (cuerpo) => {
      expect(camposDeCorrelacion(cuerpo)).toEqual({})
    },
  )

  it('descarta un id kilométrico', () => {
    expect(camposDeCorrelacion({ order: { id: 'x'.repeat(LONGITUD_MAXIMA_VALOR + 1) } })).toEqual({})
  })
})
