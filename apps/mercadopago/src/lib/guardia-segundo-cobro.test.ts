import { describe, expect, it, vi } from 'vitest'
import { MercadoPagoHttpError, MercadoPagoRespuestaInvalida, MercadoPagoSinRespuesta } from '../mercadopago/error.js'
import {
  ESTADOS_QUE_BLOQUEAN,
  MAX_CANDIDATAS,
  MENSAJE_PAGO_EN_CURSO,
  MENSAJE_SIN_COMPROBAR,
  MENSAJE_TRANSACCION_AJENA,
  TTL_AJENA_MS,
  TTL_BLOQUEO_MS,
  ajenaViva,
  comprobarSegundoCobro,
  type ParametrosGuardia,
} from './guardia-segundo-cobro.js'
import { referenciaParaMercadoPago } from './referencia.js'

const AHORA = new Date('2026-12-03T12:00:00.000Z')
const APP = 'QXBwOjE='
const OTRA_APP = 'QXBwOjI='
const idTx = (n: number) => Buffer.from(`TransactionItem:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`).toString('base64')
const CHECKOUT = Buffer.from('Checkout:abc').toString('base64')
const MIA = idTx(1)

const haceMin = (min: number) => new Date(AHORA.getTime() - min * 60_000).toISOString()
const nuestra = { __typename: 'App', id: APP }

interface TxOpc {
  n: number
  min?: number
  psp?: string
  autor?: { __typename: string; id?: string } | null
  eventos?: Array<{ type: string; pspReference?: string; createdBy?: { __typename: string; id?: string } | null }>
}
const tx = ({ n, min = 5, psp = 'pref-1', autor = nuestra, eventos = [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-1' }] }: TxOpc) => ({
  id: idTx(n),
  pspReference: psp,
  createdAt: haceMin(min),
  createdBy: autor,
  events: eventos.map((e) => ({ pspReference: '', createdBy: nuestra, ...e })),
})

const pago = (status: string) => ({ id: 99, status })

function parametros(transacciones: unknown, buscar: ParametrosGuardia['mercadopago']['buscarPagosPorReferencia'], extra: Partial<ParametrosGuardia> = {}) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const p: ParametrosGuardia = {
    sourceObject: { __typename: 'Checkout', id: CHECKOUT, transactions: transacciones },
    appId: APP,
    transactionId: MIA,
    mercadopago: { buscarPagosPorReferencia: buscar },
    signal: new AbortController().signal,
    restanteMs: () => 10_000,
    log,
    ahora: () => AHORA,
    ...extra,
  }
  return { p, log }
}

describe('guardia de segundo cobro de Mercado Pago (B-2820)', () => {
  it.each(ESTADOS_QUE_BLOQUEAN)('otra transacción viva del checkout con un pago %s → bloquea «pago en curso»', async (estado) => {
    const buscar = vi.fn().mockResolvedValue([pago(estado)])
    const { p } = parametros([tx({ n: 1 }), tx({ n: 2 })], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    // Consulta por la external_reference de la OTRA transacción, con la señal del plazo.
    expect(buscar).toHaveBeenCalledTimes(1)
    expect(buscar.mock.calls[0]![0]).toBe(referenciaParaMercadoPago(idTx(2)))
    expect(buscar.mock.calls[0]![1]).toBeInstanceOf(AbortSignal)
  })

  it('los estados que bloquean son exactamente los de un pago aprobado o en curso', () => {
    expect([...ESTADOS_QUE_BLOQUEAN].sort()).toEqual(['approved', 'authorized', 'in_mediation', 'in_process', 'pending'])
  })

  it.each([[[]], [[pago('rejected')]], [[pago('cancelled'), pago('rejected')]], [[pago('refunded')]], [[pago('charged_back')]]])(
    'pagos sin dinero vivo (%j) → procede',
    async (pagos) => {
      const { p, log } = parametros([tx({ n: 2 })], vi.fn().mockResolvedValue(pagos))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
      expect(log.info).toHaveBeenCalled()
    },
  )

  it.each([
    ['sin respuesta', new MercadoPagoSinRespuesta('x', true)],
    ['5xx', new MercadoPagoHttpError('x', 503)],
    ['búsqueda de más de una página', new MercadoPagoRespuestaInvalida('x')],
  ])('si MP no contesta sobre una candidata (%s) → bloquea «sin comprobar»', async (_t, err) => {
    const { p, log } = parametros([tx({ n: 2 })], vi.fn().mockRejectedValue(err))
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
    expect(log.error).toHaveBeenCalled()
  })

  it('un pago vivo manda sobre un fallo de consulta en otra candidata', async () => {
    const buscar = vi.fn().mockImplementation((ref: string) =>
      ref === referenciaParaMercadoPago(idTx(2)) ? Promise.resolve([pago('approved')]) : Promise.reject(new MercadoPagoSinRespuesta('x', false)),
    )
    const { p } = parametros([tx({ n: 2 }), tx({ n: 3 })], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
  })

  describe('qué transacciones son candidatas', () => {
    const casos: Array<[string, ReturnType<typeof tx>]> = [
      ['la propia', tx({ n: 1 })],
      ['de un usuario', tx({ n: 2, autor: { __typename: 'User' } })],
      ['ya cobrada (CHARGE_SUCCESS)', tx({ n: 2, eventos: [{ type: 'CHARGE_SUCCESS', pspReference: '77' }] })],
      ['fallada con psp', tx({ n: 2, psp: '', eventos: [{ type: 'CHARGE_FAILURE', pspReference: 'pref-9' }] })],
      ['fallada por esta App sin rastro en MP', tx({ n: 2, psp: '', eventos: [{ type: 'CHARGE_FAILURE' }] })],
      [
        'sin preferencia (sin pspReference) y más vieja que el TTL',
        tx({ n: 2, min: TTL_BLOQUEO_MS / 60_000 + 1, psp: '', eventos: [{ type: 'CHARGE_ACTION_REQUIRED' }] }),
      ],
      [
        'fallada por esta App con un CANCEL_FAILURE de referencia sintética (B-2879: no es indicio de cobro)',
        tx({
          n: 2,
          psp: '',
          eventos: [{ type: 'CHARGE_FAILURE' }, { type: 'CANCEL_FAILURE', pspReference: 'sin-psp:anulacion-fallida:6f1c2a4e-0000-4000-8000-000000000001' }],
        }),
      ],
      [
        'vieja con solo un REFUND_FAILURE de referencia sintética (B-2879: no es preferencia creada)',
        tx({
          n: 2,
          min: TTL_BLOQUEO_MS / 60_000 + 1,
          psp: '',
          eventos: [
            { type: 'CHARGE_ACTION_REQUIRED' },
            { type: 'REFUND_FAILURE', pspReference: 'sin-psp:reembolso-fallido:6f1c2a4e-0000-4000-8000-000000000002' },
          ],
        }),
      ],
    ]
    it.each(casos)('no consulta a MP: %s', async (_t, t) => {
      const buscar = vi.fn().mockResolvedValue([pago('approved')])
      const { p } = parametros([t], buscar)
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
      expect(buscar).not.toHaveBeenCalled()
    })

    it('sin autor conocido o sin appId se considera propia (se consulta)', async () => {
      const buscar = vi.fn().mockResolvedValue([pago('pending')])
      const { p } = parametros([tx({ n: 2, autor: null })], buscar, { appId: undefined })
      await expect(comprobarSegundoCobro(p)).resolves.toMatchObject({ bloquear: true })
    })

    it(`consulta como mucho ${MAX_CANDIDATAS}, las más recientes`, async () => {
      const buscar = vi.fn().mockResolvedValue([])
      const transacciones = Array.from({ length: MAX_CANDIDATAS + 3 }, (_v, i) => tx({ n: i + 2, min: i + 1 }))
      const { p } = parametros(transacciones, buscar)
      await comprobarSegundoCobro(p)
      expect(buscar).toHaveBeenCalledTimes(MAX_CANDIDATAS)
      expect(buscar.mock.calls.map((c) => c[0])).toContain(referenciaParaMercadoPago(idTx(2)))
      expect(buscar.mock.calls.map((c) => c[0])).not.toContain(referenciaParaMercadoPago(idTx(MAX_CANDIDATAS + 4)))
    })

    it('un id no canónico de una candidata no se puede consultar → sin comprobar', async () => {
      const rara = { ...tx({ n: 2 }), id: 'no-es-un-id-global' }
      const { p } = parametros([rara], vi.fn().mockResolvedValue([]))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
    })
  })

  describe('fail-open sin datos del checkout (como wompi cuando Saleor no responde)', () => {
    it.each([
      ['sourceObject ausente', undefined],
      ['no es un checkout (Order)', { __typename: 'Order', id: Buffer.from('Order:1').toString('base64'), transactions: [] }],
      ['id que no es de Checkout', { id: 'abc', transactions: [] }],
    ])('%s → procede sin consultar', async (_t, sourceObject) => {
      const buscar = vi.fn()
      const { p } = parametros([], buscar, { sourceObject })
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
      expect(buscar).not.toHaveBeenCalled()
    })

    it('checkout sin la lista de transacciones (subscription antigua) → procede y lo avisa', async () => {
      const buscar = vi.fn()
      const { p, log } = parametros(undefined, buscar)
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
      expect(log.warn).toHaveBeenCalled()
      expect(buscar).not.toHaveBeenCalled()
    })

    it('una transacción mal formada en el payload se ignora sin lanzar', async () => {
      const buscar = vi.fn().mockResolvedValue([pago('approved')])
      const { p } = parametros([null, 42, { id: 5 }, tx({ n: 2 })], buscar)
      await expect(comprobarSegundoCobro(p)).resolves.toMatchObject({ bloquear: true })
      expect(buscar).toHaveBeenCalledTimes(1)
    })
  })

  describe('pagos pendientes de días (efectivo/ticket, H-1)', () => {
    it('candidata con preferencia de hace 2 días y pago pending → bloquea (sin tope de edad)', async () => {
      const buscar = vi.fn().mockResolvedValue([pago('pending')])
      const { p } = parametros([tx({ n: 2, min: 2 * 24 * 60 })], buscar)
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    })

    it('el pspReference puede estar solo en un evento: también cuenta como preferencia creada', async () => {
      const buscar = vi.fn().mockResolvedValue([pago('in_process')])
      const { p } = parametros([tx({ n: 2, min: 3 * 24 * 60, psp: '', eventos: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-9' }] })], buscar)
      await expect(comprobarSegundoCobro(p)).resolves.toMatchObject({ bloquear: true })
    })

    it('con preferencia y vieja, sin pagos vivos → procede', async () => {
      const { p } = parametros([tx({ n: 2, min: 2 * 24 * 60 })], vi.fn().mockResolvedValue([pago('rejected')]))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    })
  })

  describe('ventana de carrera (M-1, como wompi)', () => {
    const haceSeg = (seg: number) => new Date(AHORA.getTime() - seg * 1000).toISOString()

    it('candidata sin pagos creada hace < 30 s y anterior a la mía → bloquea «pago en curso»', async () => {
      const { p } = parametros([{ ...tx({ n: 2 }), createdAt: haceSeg(10) }], vi.fn().mockResolvedValue([]))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    })

    it('candidata sin pagos de hace < 30 s pero POSTERIOR a la mía → procede (la más antigua gana)', async () => {
      const mia = { ...tx({ n: 1 }), createdAt: haceSeg(20) }
      const { p } = parametros([mia, { ...tx({ n: 2 }), createdAt: haceSeg(10) }], vi.fn().mockResolvedValue([]))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    })

    it('candidata sin pagos de hace más de 30 s → procede', async () => {
      const { p } = parametros([{ ...tx({ n: 2 }), createdAt: haceSeg(45) }], vi.fn().mockResolvedValue([]))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    })

    it('candidata reciente solo con pagos rechazados no es carrera → procede', async () => {
      const { p } = parametros([{ ...tx({ n: 2 }), createdAt: haceSeg(10) }], vi.fn().mockResolvedValue([pago('rejected')]))
      await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    })
  })

  it('nunca lanza aunque el cliente lance algo inesperado', async () => {
    const { p } = parametros([tx({ n: 2 })], () => {
      throw new Error('boom')
    })
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
  })
})

describe('transacción viva de otra App del mismo checkout (B-3060)', () => {
  const otraApp = { __typename: 'App', id: OTRA_APP }
  type Eventos = NonNullable<TxOpc['eventos']>
  const pendiente: Eventos = [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'wompi-1', createdBy: otraApp }]
  const ajena = (extra: Partial<TxOpc> = {}) => tx({ n: 2, min: 2, psp: 'wompi-1', autor: otraApp, eventos: pendiente, ...extra })
  const buscarAprobado = () => vi.fn().mockResolvedValue([pago('approved')])
  const procede = async (t: ReturnType<typeof tx>) => {
    const buscar = buscarAprobado()
    const { p } = parametros([t], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    expect(buscar).not.toHaveBeenCalled()
  }

  it('de hace 2 min bloquea con «pago en curso» sin llamar a la pasarela, y lo avisa con su id', async () => {
    const buscar = buscarAprobado()
    const { p, log } = parametros([ajena()], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(buscar).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'en_curso', transaccionAjena: idTx(2), restanteMs: 10_000 }),
      expect.any(String),
    )
  })

  it('solo con CHARGE_ACTION_REQUIRED sin psp (estado desconocido) también bloquea', async () => {
    const { p } = parametros([ajena({ psp: '', eventos: [{ type: 'CHARGE_ACTION_REQUIRED' }] })], buscarAprobado())
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
  })

  it('un CHARGE_FAILURE sin psp posterior al indicio no es resultado final: sigue bloqueando', async () => {
    const buscar = buscarAprobado()
    const { p } = parametros([ajena({ eventos: [...pendiente, { type: 'CHARGE_FAILURE', createdBy: otraApp }] })], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(buscar).not.toHaveBeenCalled()
  })

  it('el tope de las ajenas es fijo: 5 minutos; el de las propias sigue en 30', () => {
    expect(TTL_AJENA_MS).toBe(5 * 60_000)
    expect(TTL_BLOQUEO_MS).toBe(30 * 60_000)
  })

  it('a los 4:59 bloquea', async () => {
    const buscar = buscarAprobado()
    const { p } = parametros([ajena({ min: 5 - 1 / 60 })], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(buscar).not.toHaveBeenCalled()
  })

  it.each([5, 6, 29])('a los %i min procede sin consultas, aunque tenga psp, y lo avisa con su id', async (min) => {
    const buscar = buscarAprobado()
    const { p, log } = parametros([ajena({ min })], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    expect(buscar).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ ajenasDejadasPasar: [idTx(2)], restanteMs: 10_000 }),
      expect.any(String),
    )
  })

  it.each<[string, Partial<TxOpc>]>([
    ['de más de 30 min', { min: 31 }],
    ['con resultado final', { min: 6, eventos: [{ type: 'CHARGE_SUCCESS', pspReference: 'wompi-1' }] }],
    ['sin indicio de cobro', { min: 6, psp: '', eventos: [] }],
  ])('una ajena %s procede sin avisar', async (_t, extra) => {
    const { p, log } = parametros([ajena(extra)], buscarAprobado())
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('una propia sin preferencia de 20 min sigue siendo candidata', async () => {
    const buscar = buscarAprobado()
    const { p } = parametros([tx({ n: 2, min: 20, psp: '', eventos: [{ type: 'CHARGE_ACTION_REQUIRED' }] })], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(buscar).toHaveBeenCalledTimes(1)
  })

  it.each<[string, string]>([
    ['CHARGE_SUCCESS', 'wompi-1'],
    ['CHARGE_FAILURE', 'wompi-1'],
    ['CHARGE_FAILURE', 'sin-cobro:6f1c2a4e-0000-4000-8000-000000000001'],
  ])('con %s (%s) ya tiene resultado final: procede', async (type, pspReference) => {
    await procede(ajena({ eventos: [...pendiente, { type, pspReference }] }))
  })

  it.each<[string, Eventos]>([
    ['solo CHARGE_FAILURE sin psp', [{ type: 'CHARGE_FAILURE' }]],
    ['solo psp sintético de reembolso fallido', [{ type: 'REFUND_FAILURE', pspReference: 'sin-psp:reembolso-fallido:6f1c2a4e-0000-4000-8000-000000000002' }]],
    ['sin eventos', []],
  ])('sin indicio de cobro (%s) procede', async (_t, eventos) => {
    await procede(ajena({ psp: '', eventos }))
  })

  it('creada por un usuario o sin autor conocido no bloquea como ajena', async () => {
    await procede(ajena({ autor: { __typename: 'User' } }))
    expect(ajenaViva(ajena({ autor: null }), APP, AHORA)).toBe(false)
  })

  it('con createdAt ilegible no bloquea', () => {
    expect(ajenaViva({ ...ajena(), createdAt: '' }, APP, AHORA)).toBe(false)
  })

  it('sin appId se comporta como hasta ahora: se considera propia y decide Mercado Pago', async () => {
    const buscar = vi.fn().mockResolvedValue([pago('rejected')])
    const { p } = parametros([ajena()], buscar, { appId: undefined })
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: false })
    expect(buscar).toHaveBeenCalledTimes(1)
  })

  it('manda sobre una propia cuya consulta fallaría: en_curso sin consultar', async () => {
    const buscar = vi.fn().mockRejectedValue(new MercadoPagoSinRespuesta('x', true))
    const { p } = parametros([tx({ n: 3 }), ajena()], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(buscar).not.toHaveBeenCalled()
  })
})

describe('la transacción que llega a iniciar es de otra App (B-3068)', () => {
  const otraApp = { __typename: 'App', id: OTRA_APP }
  const mia = (extra: Partial<TxOpc> = {}) =>
    tx({ n: 1, min: 1, psp: 'wompi-1', autor: otraApp, eventos: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'wompi-1', createdBy: otraApp }], ...extra })
  const correr = async (transacciones: unknown, extra: Partial<ParametrosGuardia> = {}) => {
    const buscar = vi.fn().mockResolvedValue([])
    const { p, log } = parametros(transacciones, buscar, extra)
    return { resultado: await comprobarSegundoCobro(p), buscar, log }
  }

  it('el mensaje fijo es el que reconoce el storefront', () => {
    expect(MENSAJE_TRANSACCION_AJENA).toBe('Este pago se inició con otro medio de pago')
  })

  it.each([
    ['con indicio de cobro', mia()],
    ['sin indicio de cobro y de hace 2 horas', mia({ min: 120, psp: '', eventos: [] })],
    ['ya cobrada', mia({ eventos: [{ type: 'CHARGE_SUCCESS', pspReference: 'w', createdBy: otraApp }] })],
  ])('%s: rechaza sin consultar la pasarela y lo avisa', async (_t, t) => {
    const { resultado, buscar, log } = await correr([t, tx({ n: 2 })])
    expect(resultado).toEqual({ bloquear: true, message: MENSAJE_TRANSACCION_AJENA })
    expect(buscar).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'transaccion_ajena', restanteMs: 10_000 }),
      expect.any(String),
    )
  })

  it('manda sobre el cobro vivo de una tercera transacción ajena', async () => {
    const { resultado } = await correr([mia(), mia({ n: 2 })])
    expect(resultado).toEqual({ bloquear: true, message: MENSAJE_TRANSACCION_AJENA })
  })

  it('la propia con indicio de cobro procede como siempre', async () => {
    const { resultado } = await correr([tx({ n: 1 })])
    expect(resultado).toEqual({ bloquear: false })
  })

  it.each<[string, unknown, Partial<ParametrosGuardia>]>([
    ['autor usuario', [mia({ autor: { __typename: 'User' } })], {}],
    ['autor nulo', [mia({ autor: null })], {}],
    ['sin appId', [mia()], { appId: undefined }],
    ['transacción ausente de la lista', [], {}],
    ['sin lista de Saleor', undefined, {}],
  ])('con %s procede', async (_t, transacciones, extra) => {
    const { resultado } = await correr(transacciones, extra)
    expect(resultado).toEqual({ bloquear: false })
  })

  it('regresión: la transacción original sigue siendo candidata en su App y ajena sin final en la otra', async () => {
    const original = tx({ n: 2, min: 1 })
    const buscar = vi.fn().mockResolvedValue([pago('pending')])
    const { p } = parametros([tx({ n: 1 }), original], buscar)
    await expect(comprobarSegundoCobro(p)).resolves.toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(buscar).toHaveBeenCalledTimes(1)
    expect(ajenaViva(original, OTRA_APP, AHORA)).toBe(true)
  })
})
