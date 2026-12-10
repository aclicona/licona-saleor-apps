import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./saleor-client.js', () => ({ obtenerTransaccionesDelCheckout: vi.fn() }))

import { obtenerTransaccionesDelCheckout, type TransaccionDeCheckout } from './saleor-client.js'
import {
  MENSAJE_PAGO_EN_CURSO,
  MENSAJE_SIN_COMPROBAR,
  MENSAJE_TRANSACCION_AJENA,
  TTL_AJENA_MS,
  ajenaViva,
  comprobarSegundoCobro,
  decidir,
  inicioDeCobro,
  seleccionarCandidatas,
  ttlBloqueoMs,
} from './guardia-segundo-cobro.js'
import type { WompiTransaction } from './wompi-client.js'
import { WompiHttpError } from './wompi-error.js'

const AHORA = new Date('2026-11-27T12:00:00Z')
const MIN = 60_000
const TTL = 30 * MIN
const CHECKOUT = Buffer.from('Checkout:1').toString('base64')
const MIA = 'mia'
const hace = (ms: number) => new Date(AHORA.getTime() - ms).toISOString()

const APP = 'QXBwOjE='
const NUESTRA_APP = { __typename: 'App', id: APP }
const OTRA_APP = { __typename: 'App', id: 'QXBwOjI=' }
const USUARIO = { __typename: 'User' }
const txn = (id: string, edadMs: number, extra: Partial<TransaccionDeCheckout> = {}): TransaccionDeCheckout => ({
  id,
  pspReference: `psp-${id}`,
  createdAt: hace(edadMs),
  createdBy: NUESTRA_APP,
  events: [],
  ...extra,
})
/** `createdAt` por defecto: hace 1 minuto, dentro de todas las ventanas que usan estos tests. */
const evento = (
  type: string,
  pspReference = '',
  createdBy: TransaccionDeCheckout['createdBy'] = NUESTRA_APP,
  createdAt = hace(MIN),
) => ({ type, pspReference, createdAt, createdBy })
/** Lo que deja en Saleor un rechazo respondido por esta App: sin pspReference en ningún sitio. */
const rechazada = (id: string, edadMs: number) => txn(id, edadMs, { pspReference: '', events: [evento('CHARGE_FAILURE')] })
/** «Failed to delivery request.»: el fallo lo crea Saleor, sin autor. */
const sinEntrega = (id: string, edadMs: number) => txn(id, edadMs, { pspReference: '', events: [evento('CHARGE_FAILURE', '', null)] })
const respuesta = (transacciones: TransaccionDeCheckout[], extra: Record<string, unknown> = {}) => ({
  appId: APP,
  transacciones,
  erroresParciales: [],
  ...extra,
})
const wompiTxn = (status: string) => ({ id: 'w', status }) as unknown as WompiTransaction

const getTransaction = vi.fn()
const findTransactionsByReference = vi.fn()
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

function conSaleor(...transacciones: TransaccionDeCheckout[]) {
  vi.mocked(obtenerTransaccionesDelCheckout).mockResolvedValue(respuesta([txn(MIA, 0, { pspReference: '' }), ...transacciones]))
}

const comprobar = (checkoutId: unknown = CHECKOUT) =>
  comprobarSegundoCobro({
    checkoutId,
    transactionId: MIA,
    wompi: { getTransaction, findTransactionsByReference },
    signal: new AbortController().signal,
    restanteMs: () => 12_000,
    log,
  })

beforeEach(() => {
  vi.useFakeTimers({ now: AHORA })
  vi.clearAllMocks()
  getTransaction.mockResolvedValue(wompiTxn('PENDING'))
  findTransactionsByReference.mockResolvedValue([])
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('ttlBloqueoMs', () => {
  it('por defecto son 30 minutos', () => {
    expect(ttlBloqueoMs({})).toBe(TTL)
  })

  it('respeta un entero positivo', () => {
    expect(ttlBloqueoMs({ WOMPI_BLOQUEO_PENDIENTE_MIN: '10' })).toBe(10 * MIN)
  })

  it.each(['', '0', '-5', '1.5', 'abc', '1e3', '10min'])('valor inválido %j cae a 30', (valor) => {
    expect(ttlBloqueoMs({ WOMPI_BLOQUEO_PENDIENTE_MIN: valor })).toBe(TTL)
  })
})

describe('seleccionarCandidatas', () => {
  const seleccionar = (transacciones: TransaccionDeCheckout[], appId: string | undefined = APP) =>
    seleccionarCandidatas(transacciones, { miId: MIA, appId, ahora: AHORA, ttlMs: TTL })
  const ids = (r: { candidatas: TransaccionDeCheckout[] }) => r.candidatas.map((t) => t.id)

  it('excluye la propia, las cobradas, las falladas y las vencidas', () => {
    const cobrada = txn('ok', MIN, { events: [evento('CHARGE_SUCCESS', 'p')] })
    const fallida = txn('ko', MIN, { events: [evento('CHARGE_FAILURE', 'p', null)] })

    const r = seleccionar([txn(MIA, 0), cobrada, fallida, rechazada('rechazo', MIN), sinEntrega('sin-entrega', MIN), txn('vieja', TTL)])

    expect(ids(r)).toEqual(['sin-entrega'])
    expect(r.vencidas.map((t) => t.id)).toEqual(['vieja'])
  })

  it.each([
    ['CANCEL_FAILURE', 'sin-psp:anulacion-fallida:6f1c2a4e-0000-4000-8000-000000000001'],
    ['REFUND_FAILURE', 'sin-psp:reembolso-fallido:6f1c2a4e-0000-4000-8000-000000000002'],
  ])('un %s con referencia sintética de fallo no es indicio de cobro: el rechazo de la App sigue siendo final (B-2879)', (type, psp) => {
    const t = txn('rechazo-y-fallo', MIN, { pspReference: '', events: [evento('CHARGE_FAILURE'), evento(type, psp)] })
    expect(ids(seleccionar([t]))).toEqual([])
  })

  it('un fallo sin pspReference creado por otro autor no es final', () => {
    const deOtra = txn('otra-app', MIN, { events: [evento('CHARGE_FAILURE', '', OTRA_APP)] })
    const deUsuario = txn('usuario', 2 * MIN, { events: [evento('CHARGE_FAILURE', '', USUARIO)] })
    expect(ids(seleccionar([deOtra, deUsuario]))).toEqual(['otra-app', 'usuario'])
  })

  it('descarta las transacciones de otra app o de un usuario; sin autor conocido se quedan', () => {
    const r = seleccionar([
      txn('nuestra', MIN),
      txn('ajena', 2 * MIN, { createdBy: OTRA_APP }),
      txn('manual', 3 * MIN, { createdBy: USUARIO }),
      txn('anonima', 4 * MIN, { createdBy: null }),
    ])
    expect(ids(r)).toEqual(['nuestra', 'anonima'])
  })

  it('sin appId no filtra por autor y el fallo de cualquier App es final', () => {
    const r = seleccionarCandidatas(
      [txn('ajena', MIN, { createdBy: OTRA_APP }), txn('manual', 2 * MIN, { createdBy: USUARIO }), rechazada('rechazo', MIN)],
      { miId: MIA, appId: undefined, ahora: AHORA, ttlMs: TTL },
    )
    expect(ids(r)).toEqual(['ajena', 'manual'])
  })

  it('deja solo las 5 más recientes, sin mutar la entrada', () => {
    const entrada = [7, 2, 5, 1, 6, 3, 4].map((n) => txn(`t${n}`, n * MIN))
    const copia = [...entrada]

    expect(ids(seleccionar(entrada))).toEqual(['t1', 't2', 't3', 't4', 't5'])
    expect(entrada).toEqual(copia)
  })
})

describe('edad medida desde el evento más antiguo con pspReference (B-2802)', () => {
  const ctx = { miId: MIA, appId: APP, ahora: AHORA, ttlMs: TTL }

  it('creada hace más de 30 min con un evento con pspReference reciente: vigente', () => {
    const t = txn('reusada', 2 * TTL, { events: [evento('CHARGE_ACTION_REQUIRED', 'w1', NUESTRA_APP, hace(5 * MIN))] })
    expect(seleccionarCandidatas([t], ctx).candidatas.map((x) => x.id)).toEqual(['reusada'])
  })

  it('antigua con un único evento viejo con pspReference: no vigente', () => {
    const t = txn('vieja', 2 * TTL, { events: [evento('CHARGE_ACTION_REQUIRED', 'w1', NUESTRA_APP, hace(TTL + MIN))] })
    const r = seleccionarCandidatas([t], ctx)
    expect(r.candidatas).toEqual([])
    expect(r.vencidas.map((x) => x.id)).toEqual(['vieja'])
  })

  it('sin eventos con pspReference usa createdAt', () => {
    const vieja = txn('vieja', TTL + MIN, { events: [evento('CHARGE_ACTION_REQUIRED', '', NUESTRA_APP, hace(MIN))] })
    const nueva = txn('nueva', MIN, { events: [evento('CHARGE_ACTION_REQUIRED', '', NUESTRA_APP, hace(2 * TTL))] })
    const r = seleccionarCandidatas([vieja, nueva], ctx)
    expect(r.candidatas.map((x) => x.id)).toEqual(['nueva'])
    expect(r.vencidas.map((x) => x.id)).toEqual(['vieja'])
  })

  it('varios eventos: toma el más antiguo con pspReference e ignora los que no tienen', () => {
    const t = txn('varios', 3 * TTL, {
      events: [
        evento('CHARGE_REQUEST', '', NUESTRA_APP, hace(3 * TTL)),
        evento('CHARGE_ACTION_REQUIRED', 'w1', NUESTRA_APP, hace(TTL + 5 * MIN)),
        evento('CHARGE_ACTION_REQUIRED', 'w1', NUESTRA_APP, hace(MIN)),
      ],
    })
    expect(inicioDeCobro(t)).toBe(hace(TTL + 5 * MIN))
    expect(seleccionarCandidatas([t], ctx).vencidas.map((x) => x.id)).toEqual(['varios'])
  })

  it('la ventana de carrera también usa esa edad', () => {
    const vieja = txn('r', 2 * TTL, { events: [evento('CHARGE_ACTION_REQUIRED', 'w1', NUESTRA_APP, hace(5_000))] })
    const consultadas = [{ candidata: vieja, consulta: { tipo: 'wompi' as const, estados: [] } }]
    expect(decidir(consultadas, { id: 'z', createdAt: hace(1_000) }, AHORA)).toBe('en_curso')
  })
})

describe('decidir', () => {
  const mia = { id: 'm', createdAt: hace(1_000) }
  const sinRastro = (id: string, edadMs: number) => ({ candidata: txn(id, edadMs), consulta: { tipo: 'wompi' as const, estados: [] } })

  it('desempata por id cuando ambas nacieron en el mismo instante', () => {
    expect(decidir([sinRastro('a', 1_000)], mia, AHORA)).toBe('en_curso')
    expect(decidir([sinRastro('z', 1_000)], mia, AHORA)).toBe('proceder')
  })

  it('un pago vivo manda sobre una consulta fallida', () => {
    const fallida = { candidata: txn('a', MIN), consulta: { tipo: 'fallo' as const } }
    const viva = { candidata: txn('b', MIN), consulta: { tipo: 'wompi' as const, estados: ['PENDING'] } }
    expect(decidir([fallida, viva], mia, AHORA)).toBe('en_curso')
    expect(decidir([fallida], mia, AHORA)).toBe('sin_comprobar')
  })

  it('un estado que no es final de fallo bloquea (desconocido ≠ rechazo)', () => {
    const rara = { candidata: txn('a', MIN), consulta: { tipo: 'wompi' as const, estados: ['OTRO'] } }
    expect(decidir([rara], mia, AHORA)).toBe('en_curso')
  })
})

describe('comprobarSegundoCobro', () => {
  it('sin otras transacciones procede sin consultar Wompi', async () => {
    conSaleor()
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(getTransaction).not.toHaveBeenCalled()
    expect(findTransactionsByReference).not.toHaveBeenCalled()
  })

  it.each(['PENDING', 'APPROVED'])('%s en Wompi bloquea con el mensaje fijo', async (estado) => {
    conSaleor(txn('otra', MIN))
    getTransaction.mockResolvedValue(wompiTxn(estado))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(getTransaction).toHaveBeenCalledWith('psp-otra', expect.any(AbortSignal))
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ restanteMs: 12_000 }), expect.any(String))
  })

  it.each(['DECLINED', 'ERROR', 'VOIDED'])('%s en Wompi procede', async (estado) => {
    conSaleor(txn('otra', MIN))
    getTransaction.mockResolvedValue(wompiTxn(estado))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('CHARGE_FAILURE con pspReference procede sin consultar', async () => {
    conSaleor(txn('otra', MIN, { events: [evento('CHARGE_FAILURE', 'psp-otra')] }))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(getTransaction).not.toHaveBeenCalled()
  })

  it('una pendiente más vieja que el TTL procede con warn', async () => {
    conSaleor(txn('vieja', TTL + MIN))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(getTransaction).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ vencidas: ['vieja'] }), expect.any(String))
  })

  it('el TTL sale de WOMPI_BLOQUEO_PENDIENTE_MIN', async () => {
    vi.stubEnv('WOMPI_BLOQUEO_PENDIENTE_MIN', '5')
    conSaleor(txn('otra', 6 * MIN))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('sin pspReference busca por reference y bloquea si está PENDING', async () => {
    conSaleor(txn('otra', MIN, { pspReference: '' }))
    findTransactionsByReference.mockResolvedValue([wompiTxn('PENDING')])
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(findTransactionsByReference).toHaveBeenCalledWith('otra', expect.any(AbortSignal))
    expect(getTransaction).not.toHaveBeenCalled()
  })

  it('la reference respeta la codificación configurada', async () => {
    vi.stubEnv('WOMPI_REFERENCIA_CODIFICADA', 'true')
    conSaleor(txn('otra', MIN, { pspReference: '' }))
    await comprobar()
    expect(findTransactionsByReference).toHaveBeenCalledWith(Buffer.from('otra').toString('base64url'), expect.any(AbortSignal))
  })

  it('sin rastro en Wompi y con más de 30 s procede', async () => {
    conSaleor(txn('otra', 31_000, { pspReference: '' }))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('carrera: la candidata sin rastro es más antigua y reciente, la mía cede', async () => {
    conSaleor(txn('otra', 5_000, { pspReference: '' }))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
  })

  it('carrera: la mía es la más antigua, procede', async () => {
    vi.mocked(obtenerTransaccionesDelCheckout).mockResolvedValue(
      respuesta([txn(MIA, 8_000, { pspReference: '' }), txn('otra', 2_000, { pspReference: '' })]),
    )
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('si la consulta a Saleor falla, procede (fail-open) con log.error', async () => {
    vi.mocked(obtenerTransaccionesDelCheckout).mockRejectedValue(new Error('saleor caído'))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ restanteMs: 12_000 }), expect.any(String))
  })

  it('si Wompi falla habiendo candidata, rechaza (fail-closed) sin texto del error', async () => {
    conSaleor(txn('otra', MIN))
    getTransaction.mockRejectedValue(new Error('secreto-interno'))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
    expect(log.error).toHaveBeenCalled()
  })

  it('ignora mi propia transacción', async () => {
    vi.mocked(obtenerTransaccionesDelCheckout).mockResolvedValue(respuesta([txn(MIA, MIN)]))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(getTransaction).not.toHaveBeenCalled()
  })

  it.each([undefined, '', 42, Buffer.from('Order:1').toString('base64')])('sin id de Checkout (%j) no corre', async (id) => {
    expect(
      await comprobarSegundoCobro({
        checkoutId: id,
        transactionId: MIA,
        wompi: { getTransaction, findTransactionsByReference },
        signal: new AbortController().signal,
        restanteMs: () => 1,
        log,
      }),
    ).toEqual({ bloquear: false })
    expect(obtenerTransaccionesDelCheckout).not.toHaveBeenCalled()
  })

  it('con más de 5 candidatas consulta solo 5', async () => {
    conSaleor(...[1, 2, 3, 4, 5, 6, 7].map((n) => txn(`t${n}`, n * MIN)))
    getTransaction.mockResolvedValue(wompiTxn('DECLINED'))
    await comprobar()
    expect(getTransaction).toHaveBeenCalledTimes(5)
  })

  it('6 rechazos de la App no tapan un PENDING más antiguo', async () => {
    conSaleor(...[1, 2, 3, 4, 5, 6].map((n) => rechazada(`r${n}`, n * MIN)), txn('pendiente', 10 * MIN))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(getTransaction).toHaveBeenCalledWith('psp-pendiente', expect.any(AbortSignal))
    expect(findTransactionsByReference).not.toHaveBeenCalled()
  })

  it('un rechazo de la App de hace 5 s no bloquea el reintento', async () => {
    conSaleor(rechazada('r', 5_000))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(findTransactionsByReference).not.toHaveBeenCalled()
  })

  it('un fallo de entrega de Saleor (sin autor) de hace 5 s sigue siendo candidata', async () => {
    conSaleor(sinEntrega('s', 5_000))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(findTransactionsByReference).toHaveBeenCalledWith('s', expect.any(AbortSignal))
  })

  it('un rechazo de la App anterior a un cobro con la misma clave no esconde ese cobro', async () => {
    conSaleor(
      txn('reintentada', MIN, {
        pspReference: 'w1',
        events: [evento('CHARGE_FAILURE'), evento('CHARGE_ACTION_REQUIRED', 'w1')],
      }),
    )
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(getTransaction).toHaveBeenCalledWith('w1', expect.any(AbortSignal))
  })

  it('un fallo de la App tras un inicio de estado desconocido no es final: decide Wompi por reference', async () => {
    conSaleor(
      txn('ambigua', MIN, {
        pspReference: '',
        events: [evento('CHARGE_ACTION_REQUIRED'), evento('CHARGE_FAILURE')],
      }),
    )
    findTransactionsByReference.mockResolvedValue([wompiTxn('PENDING')])
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(findTransactionsByReference).toHaveBeenCalledWith('ambigua', expect.any(AbortSignal))
  })

  it('con solo un fallo de la App y ningún indicio de cobro no es candidata', async () => {
    conSaleor(txn('solo-rechazo', MIN, { pspReference: '', events: [evento('CHARGE_FAILURE')] }))
    findTransactionsByReference.mockResolvedValue([wompiTxn('PENDING')])
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(findTransactionsByReference).not.toHaveBeenCalled()
  })

  it('404 de getTransaction es «sin rastro», no un fallo', async () => {
    conSaleor(txn('otra', MIN))
    getTransaction.mockRejectedValue(new WompiHttpError('Wompi 404', 404))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(log.error).not.toHaveBeenCalled()
  })

  it.each([401, 429, 500])('un %d de getTransaction sigue bloqueando', async (status) => {
    conSaleor(txn('otra', MIN))
    getTransaction.mockRejectedValue(new WompiHttpError('Wompi', status))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
  })

  it('la fase de Wompi tiene tope propio de 4 s y deja restanteMs al salir', async () => {
    const tope = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(tope.signal)
    conSaleor(txn('otra', MIN))
    getTransaction.mockImplementation(
      (_id: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('abortada')))
          tope.abort()
        }),
    )

    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
    expect(timeout).toHaveBeenCalledWith(4_000)
    expect(log.warn).toHaveBeenLastCalledWith(expect.objectContaining({ restanteMs: 12_000 }), expect.any(String))
  })

  it('el plazo global también corta la fase de Wompi', async () => {
    const plazo = new AbortController()
    conSaleor(txn('otra', MIN))
    getTransaction.mockImplementation(
      (_id: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('abortada')))
          plazo.abort()
        }),
    )
    const r = await comprobarSegundoCobro({
      checkoutId: CHECKOUT,
      transactionId: MIA,
      wompi: { getTransaction, findTransactionsByReference },
      signal: plazo.signal,
      restanteMs: () => 0,
      log,
    })
    expect(r).toEqual({ bloquear: true, message: MENSAJE_SIN_COMPROBAR })
  })

  it('los errores parciales de Saleor se registran y la guardia sigue', async () => {
    vi.mocked(obtenerTransaccionesDelCheckout).mockResolvedValue(
      respuesta([txn('otra', MIN, { createdBy: null })], { erroresParciales: ['createdBy falló'] }),
    )
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ erroresParciales: ['createdBy falló'] }), expect.any(String))
  })

  it('los mensajes hacia Saleor son fijos', () => {
    expect(MENSAJE_PAGO_EN_CURSO).toBe('Ya hay un pago en curso para este carrito')
    expect(MENSAJE_SIN_COMPROBAR).toBe('No se pudo comprobar un pago anterior; reintente')
  })
})

describe('transacción viva de otra App del mismo checkout (B-3060)', () => {
  const ajena = (edadMs: number, extra: Partial<TransaccionDeCheckout> = {}) =>
    txn('ajena', edadMs, {
      createdBy: OTRA_APP,
      events: [evento('CHARGE_ACTION_REQUIRED', 'psp-ajena', OTRA_APP)],
      ...extra,
    })
  const sinConsultas = () => {
    expect(getTransaction).not.toHaveBeenCalled()
    expect(findTransactionsByReference).not.toHaveBeenCalled()
  }

  it('de hace 2 min bloquea con «pago en curso» sin llamar a la pasarela, y lo avisa con su id', async () => {
    conSaleor(ajena(2 * MIN))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    sinConsultas()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'en_curso', transaccionAjena: 'ajena', restanteMs: 12_000 }),
      expect.any(String),
    )
  })

  it('solo con CHARGE_ACTION_REQUIRED sin psp (estado desconocido) también bloquea', async () => {
    conSaleor(ajena(2 * MIN, { pspReference: '', events: [evento('CHARGE_ACTION_REQUIRED', '', OTRA_APP)] }))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
  })

  it('un CHARGE_FAILURE sin psp posterior al indicio no es resultado final: sigue bloqueando', async () => {
    conSaleor(
      ajena(2 * MIN, {
        events: [
          evento('CHARGE_ACTION_REQUIRED', 'psp-ajena', OTRA_APP, hace(90_000)),
          evento('CHARGE_FAILURE', '', OTRA_APP, hace(MIN)),
        ],
      }),
    )
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    sinConsultas()
  })

  it('el tope de las ajenas es fijo: 5 minutos', () => {
    expect(TTL_AJENA_MS).toBe(5 * MIN)
  })

  it('a los 4:59 bloquea', async () => {
    conSaleor(ajena(5 * MIN - 1_000))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    sinConsultas()
  })

  it.each([5, 6, 29])('a los %i min procede sin consultas y lo avisa con su id', async (min) => {
    conSaleor(ajena(min * MIN))
    expect(await comprobar()).toEqual({ bloquear: false })
    sinConsultas()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ ajenasDejadasPasar: ['ajena'], restanteMs: 12_000 }),
      expect.any(String),
    )
  })

  it.each([
    ['de más de 30 min', ajena(31 * MIN)],
    ['con resultado final', ajena(6 * MIN, { events: [evento('CHARGE_SUCCESS', 'psp-ajena', OTRA_APP)] })],
    ['sin indicio de cobro', ajena(6 * MIN, { pspReference: '', events: [] })],
  ])('una ajena %s procede sin avisar', async (_t, t) => {
    conSaleor(t)
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('el TTL cuenta desde createdAt, no desde el último evento', async () => {
    conSaleor(ajena(6 * MIN, { events: [evento('CHARGE_ACTION_REQUIRED', 'psp-ajena', OTRA_APP, hace(MIN))] }))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('WOMPI_BLOQUEO_PENDIENTE_MIN no alarga el tope de las ajenas, pero sí el de las propias', async () => {
    vi.stubEnv('WOMPI_BLOQUEO_PENDIENTE_MIN', '60')
    conSaleor(ajena(6 * MIN))
    expect(await comprobar()).toEqual({ bloquear: false })
    sinConsultas()
    conSaleor(txn('propia', 45 * MIN))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(getTransaction).toHaveBeenCalledWith('psp-propia', expect.any(AbortSignal))
  })

  it.each([
    ['CHARGE_SUCCESS', 'psp-ajena'],
    ['CHARGE_FAILURE', 'psp-ajena'],
    ['CHARGE_FAILURE', 'sin-cobro:6f1c2a4e-0000-4000-8000-000000000001'],
  ])('con %s (%s) ya tiene resultado final: procede', async (type, psp) => {
    conSaleor(ajena(2 * MIN, { events: [evento('CHARGE_ACTION_REQUIRED', '', OTRA_APP), evento(type, psp, OTRA_APP)] }))
    expect(await comprobar()).toEqual({ bloquear: false })
    sinConsultas()
  })

  it.each([
    ['solo CHARGE_FAILURE sin psp', [evento('CHARGE_FAILURE', '', OTRA_APP)]],
    ['solo psp sintético de reembolso fallido', [evento('REFUND_FAILURE', 'sin-psp:reembolso-fallido:6f1c2a4e-0000-4000-8000-000000000002', OTRA_APP)]],
    ['sin eventos', []],
  ])('sin indicio de cobro (%s) procede', async (_t, events) => {
    conSaleor(ajena(2 * MIN, { pspReference: '', events }))
    expect(await comprobar()).toEqual({ bloquear: false })
    sinConsultas()
  })

  it.each([
    ['un usuario', USUARIO],
    ['autor desconocido', null],
  ])('creada por %s no bloquea como ajena', (_t, createdBy) => {
    expect(ajenaViva(ajena(2 * MIN, { createdBy }), APP, AHORA)).toBe(false)
  })

  it('la de un usuario se sigue ignorando sin consultar', async () => {
    conSaleor(ajena(2 * MIN, { createdBy: USUARIO }))
    expect(await comprobar()).toEqual({ bloquear: false })
    sinConsultas()
  })

  it('con createdAt ilegible no bloquea', () => {
    expect(ajenaViva({ ...ajena(MIN), createdAt: '' }, APP, AHORA)).toBe(false)
  })

  it('sin appId se comporta como hasta ahora: se considera propia y decide Wompi', async () => {
    vi.mocked(obtenerTransaccionesDelCheckout).mockResolvedValue(respuesta([ajena(2 * MIN)], { appId: undefined }))
    getTransaction.mockResolvedValue(wompiTxn('DECLINED'))
    expect(await comprobar()).toEqual({ bloquear: false })
    expect(getTransaction).toHaveBeenCalledWith('psp-ajena', expect.any(AbortSignal))
  })

  it('manda sobre una propia cuya consulta fallaría: en_curso sin consultar', async () => {
    conSaleor(txn('propia', MIN), ajena(2 * MIN))
    getTransaction.mockRejectedValue(new Error('caída'))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    sinConsultas()
  })
})

describe('la transacción que llega a iniciar es de otra App (B-3068)', () => {
  const mia = (extra: Partial<TransaccionDeCheckout> = {}) =>
    txn(MIA, MIN, { createdBy: OTRA_APP, events: [evento('CHARGE_ACTION_REQUIRED', `psp-${MIA}`, OTRA_APP)], ...extra })
  const saleor = (extra: Record<string, unknown> = {}, ...transacciones: TransaccionDeCheckout[]) =>
    vi.mocked(obtenerTransaccionesDelCheckout).mockResolvedValue(respuesta(transacciones, extra))
  const sinConsultas = () => {
    expect(getTransaction).not.toHaveBeenCalled()
    expect(findTransactionsByReference).not.toHaveBeenCalled()
  }

  it('el mensaje fijo es el que reconoce el storefront', () => {
    expect(MENSAJE_TRANSACCION_AJENA).toBe('Este pago se inició con otro medio de pago')
  })

  it.each([
    ['con indicio de cobro', mia()],
    ['sin indicio de cobro y de hace 2 horas', mia({ createdAt: hace(120 * MIN), pspReference: '', events: [] })],
    ['ya cobrada', mia({ events: [evento('CHARGE_SUCCESS', 'p', OTRA_APP)] })],
  ])('%s: rechaza sin consultar la pasarela y lo avisa', async (_t, t) => {
    saleor({}, t, txn('propia', MIN))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_TRANSACCION_AJENA })
    sinConsultas()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'transaccion_ajena', restanteMs: 12_000 }),
      expect.any(String),
    )
  })

  it('manda sobre el cobro vivo de una tercera transacción ajena', async () => {
    saleor({}, mia(), txn('ajena', MIN, { createdBy: OTRA_APP, events: [evento('CHARGE_ACTION_REQUIRED', 'psp-ajena', OTRA_APP)] }))
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_TRANSACCION_AJENA })
  })

  it('la propia con indicio de cobro procede como siempre', async () => {
    saleor({}, txn(MIA, MIN, { events: [evento('CHARGE_ACTION_REQUIRED', `psp-${MIA}`)] }))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it.each([
    ['autor usuario', {}, [mia({ createdBy: USUARIO })]],
    ['autor nulo', {}, [mia({ createdBy: null })]],
    ['sin appId', { appId: undefined }, [mia()]],
    ['ausente de la lista', {}, []],
  ])('con %s procede', async (_t, extra, transacciones) => {
    saleor(extra, ...(transacciones as TransaccionDeCheckout[]))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('con Saleor sin responder procede', async () => {
    vi.mocked(obtenerTransaccionesDelCheckout).mockRejectedValue(new Error('caída'))
    expect(await comprobar()).toEqual({ bloquear: false })
  })

  it('regresión: la transacción original sigue siendo candidata en su App y ajena sin final en la otra', async () => {
    const original = txn('original', MIN, { events: [evento('CHARGE_ACTION_REQUIRED', 'psp-original')] })
    // En su propia App: se consulta a Wompi.
    saleor({}, txn(MIA, 0, { pspReference: '' }), original)
    expect(await comprobar()).toEqual({ bloquear: true, message: MENSAJE_PAGO_EN_CURSO })
    expect(getTransaction).toHaveBeenCalledWith('psp-original', expect.any(AbortSignal))
    // Vista desde la otra App: bloquea sin consultar.
    expect(ajenaViva(original, OTRA_APP.id, AHORA)).toBe(true)
  })
})
