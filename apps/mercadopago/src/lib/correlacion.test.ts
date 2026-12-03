import { describe, it, expect } from 'vitest'
import { LONGITUD_MAXIMA_VALOR, camposDeCorrelacion } from './correlacion.js'

describe('camposDeCorrelacion (mercadopago)', () => {
  it('extrae checkoutId, transactionId y pspReference con los nombres canónicos', () => {
    expect(
      camposDeCorrelacion({ sourceObject: { id: 'Q2hlY2tvdXQ6MQ==' }, transaction: { id: 'VHJhbnNhY3Rpb246MQ==', pspReference: 'mp-1' } }),
    ).toEqual({ checkoutId: 'Q2hlY2tvdXQ6MQ==', transactionId: 'VHJhbnNhY3Rpb246MQ==', pspReference: 'mp-1' })
  })

  it('no etiqueta como checkoutId el id de un Order', () => {
    expect(camposDeCorrelacion({ sourceObject: { __typename: 'Order', id: 'T3JkZXI6MQ==' } })).toEqual({})
  })

  it.each([undefined, null, 'texto', 42, {}, { transaction: null }, { transaction: { id: 7 } }, { transaction: { id: '  ' } }])(
    'nunca lanza y no devuelve campos con %j',
    (cuerpo) => {
      expect(camposDeCorrelacion(cuerpo)).toEqual({})
    },
  )

  it('descarta un id kilométrico', () => {
    expect(camposDeCorrelacion({ transaction: { id: 'x'.repeat(LONGITUD_MAXIMA_VALOR + 1) } })).toEqual({})
  })
})
