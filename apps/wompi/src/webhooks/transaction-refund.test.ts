import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { FastifyReply, FastifyRequest } from 'fastify'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))
vi.mock('../lib/wompi-client.js', () => ({ wompiClient: vi.fn() }))

import { wompiClient } from '../lib/wompi-client.js'
import { verifySaleorWebhook } from '@licona/webhook-utils'
import { transactionRefundHandler, PLAZO_GLOBAL_MS } from './transaction-refund.js'
import { WompiHttpError } from '../lib/wompi-error.js'
import { SEPARADOR_REEMBOLSO_SIN_ID, esReferenciaSinId } from '../lib/referencia-reembolso.js'

const refundTransaction = vi.fn()
const getRefund = vi.fn()
const getTransaction = vi.fn()

const PSP = '12084641-1791286722-99200'
/** Transacción tal como la devuelve `GET /transactions/{psp}`; por defecto, tarjeta de crédito. */
const txn = (extra: Record<string, unknown> = {}) => ({
  id: PSP,
  status: 'APPROVED',
  payment_method_type: 'CARD',
  payment_method: { extra: { card_type: 'CREDIT' } },
  ...extra,
})

async function correr() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const body = {
    transaction: { id: 'T', pspReference: '12084641-1791286722-99200' },
    action: { amount: 3000 },
  }
  const req = {
    rawBody: '{}',
    body,
    headers: {},
    log,
  } as unknown as FastifyRequest
  let payload: any
  const reply = {
    status: () => reply,
    send: (p: unknown) => ((payload = p), reply),
  }
  const promesa = transactionRefundHandler(req, reply as unknown as FastifyReply)
  await vi.runAllTimersAsync()
  await promesa
  return { payload, log }
}

const refund = (status: string, extra = {}) => ({
  id: 30954,
  transaction_id: 'x',
  status,
  amount_in_cents: 300000,
  ...extra,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  getTransaction.mockResolvedValue(txn())
  vi.mocked(wompiClient).mockReturnValue({
    refundTransaction,
    getRefund,
    getTransaction,
  } as unknown as ReturnType<typeof wompiClient>)
})
afterEach(() => {
  vi.useRealTimers()
})

const SIN_DINERO = 'Esta solicitud no movió dinero.'
/** Crédito confirmado (liquidado o no): devolución por el soporte de Wompi (B-3445). */
const M2C = `Wompi aún no tiene activas las devoluciones automáticas a tarjeta de crédito: esta solicitud no movió dinero. Pide la devolución al soporte de Wompi con el id de transacción ${PSP} (WhatsApp +57 322 280 4391 o su formulario de soporte, días hábiles de 8 a.m. a 5 p.m.). El dinero llega hasta 15 días hábiles después de que Wompi confirme. Cuando confirme, regístrala en el pedido como devolución manual. Texto de Wompi:`
/** Medio no confirmado como crédito (tarjeta sin card_type, consulta fallida). */
const M2D = `Wompi rechazó el reembolso y esta solicitud no movió dinero. Si se pagó con tarjeta de crédito, Wompi aún no tiene activas las devoluciones automáticas: pide la devolución a su soporte con el id de transacción ${PSP} (WhatsApp +57 322 280 4391 o su formulario, días hábiles de 8 a.m. a 5 p.m.; hasta 15 días hábiles) y regístrala luego en el pedido. Si fue con tarjeta débito, devuelve por transferencia; confírmalo antes en el panel de Wompi. Texto de Wompi:`
/** La variante de desconocido es larga: el tope de 512 recorta la cola «Texto de Wompi», nunca la instrucción. */
const expectM2D = (message: string) => {
  expect(message.startsWith(`${M2D} transaction_id:`)).toBe(true)
  expect(message.length).toBeLessThanOrEqual(512)
}
const SIN_RESTOS = /aunque ya está liquidado|Reintenta|3 días hábiles/
const M3 =
  'Wompi rechazó el reembolso por el importe: supera lo que queda por reembolsar o ya hay un reembolso en curso para este pago. Esta solicitud no movió dinero. Antes de devolver a mano, revisa en el panel de Wompi si este pago ya tiene un reembolso. Texto de Wompi:'
const M1 = (medio: string) =>
  `Wompi no reembolsa por API los pagos con ${medio}: solo los de tarjeta de crédito. No se pidió nada a Wompi ni se movió dinero. Devuelve el dinero al comprador por transferencia y regístralo en el pedido como devolución manual.`

const PREFIJO_SIN_ID = /^12084641-1791286722-99200:reembolso-sin-id:[0-9a-f-]{36}$/
/** B-2863: todo REFUND_FAILURE sin reembolso en Wompi lleva una referencia sintética única (Saleor deduplica por psp + tipo). */
const PREFIJO_FALLIDO = /^12084641-1791286722-99200:reembolso-fallido:[0-9a-f-]{36}$/
const FALLIDO = expect.stringMatching(PREFIJO_FALLIDO)

// El separador es compartido con la conciliación (B-1077): si cambia en un solo sitio, esto falla.
it('la referencia sin-id usa el separador compartido que reconoce la conciliación', () => {
  expect(SEPARADOR_REEMBOLSO_SIN_ID).toBe(':reembolso-sin-id:')
  expect(esReferenciaSinId(`12084641-1791286722-99200${SEPARADOR_REEMBOLSO_SIN_ID}x`)).toBe(true)
})

describe('transactionRefundHandler — POST /refunds con sondeo (B-432)', () => {
  it('crea el reembolso con el id de Wompi y el importe en centavos', async () => {
    refundTransaction.mockResolvedValue(refund('APPROVED'))
    await correr()
    expect(refundTransaction).toHaveBeenCalledWith('12084641-1791286722-99200', 300000, expect.any(AbortSignal), 'T')
  })
  it('APPROVED inmediato -> REFUND_SUCCESS con pspReference = id del refund', async () => {
    refundTransaction.mockResolvedValue(refund('APPROVED'))
    const { payload } = await correr()
    expect(payload).toEqual({
      result: 'REFUND_SUCCESS',
      amount: 3000,
      pspReference: '30954',
    })
    expect(getRefund).not.toHaveBeenCalled()
  })
  it('PENDING y luego APPROVED tras sondeo -> REFUND_SUCCESS', async () => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockResolvedValueOnce(refund('PENDING')).mockResolvedValueOnce(refund('APPROVED'))
    const { payload } = await correr()
    expect(getRefund).toHaveBeenCalledTimes(2)
    expect(payload).toMatchObject({
      result: 'REFUND_SUCCESS',
      pspReference: '30954',
    })
  })
  it('PENDING persistente -> respuesta asíncrona (solo pspReference) y warn', async () => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockResolvedValue(refund('PENDING'))
    const { payload, log } = await correr()
    expect(payload).toEqual({ pspReference: '30954' })
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'Reembolso pendiente en Wompi, revisar')
  })
  it('PROCESSING persistente -> no final (solo pspReference), nunca REFUND_FAILURE (B-2523)', async () => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockResolvedValue(refund('PROCESSING'))
    const { payload } = await correr()
    expect(payload).toEqual({ pspReference: '30954' })
  })
  it('PROCESSING al crear -> se sondea y un APPROVED posterior da REFUND_SUCCESS (B-2523)', async () => {
    refundTransaction.mockResolvedValue(refund('PROCESSING'))
    getRefund.mockResolvedValue(refund('APPROVED'))
    const { payload } = await correr()
    expect(payload).toMatchObject({ result: 'REFUND_SUCCESS' })
  })
  it('CANCELLED -> REFUND_FAILURE (B-2523)', async () => {
    refundTransaction.mockResolvedValue(refund('CANCELLED'))
    const { payload } = await correr()
    expect(payload).toMatchObject({ result: 'REFUND_FAILURE' })
  })
  it('DECLINED -> REFUND_FAILURE con status_message', async () => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockResolvedValue(refund('DECLINED', { status_message: 'Sin fondos' }))
    const { payload } = await correr()
    expect(payload).toMatchObject({
      result: 'REFUND_FAILURE',
      message: 'Sin fondos',
    })
  })
  it('DECLINED inmediato en el POST (V2, B-2856) -> REFUND_FAILURE final con el id, sin sondear', async () => {
    refundTransaction.mockResolvedValue(refund('DECLINED', { status_message: 'Rechazado' }))
    const { payload } = await correr()
    expect(payload).toEqual({ result: 'REFUND_FAILURE', amount: 3000, pspReference: '30954', message: 'Rechazado' })
    expect(getRefund).not.toHaveBeenCalled()
  })
  it('DECLINED inmediato sin status_message -> REFUND_FAILURE con mensaje genérico (B-2856)', async () => {
    refundTransaction.mockResolvedValue(refund('DECLINED'))
    const { payload } = await correr()
    expect(payload).toMatchObject({ result: 'REFUND_FAILURE', message: 'Reembolso DECLINED en Wompi' })
  })
  it('PENDING en el POST (producción) -> se sondea con getRefund (B-2856)', async () => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockResolvedValue(refund('APPROVED'))
    const { payload } = await correr()
    expect(getRefund).toHaveBeenCalledWith('30954', expect.any(AbortSignal))
    expect(payload).toEqual({ result: 'REFUND_SUCCESS', amount: 3000, pspReference: '30954' })
  })
  it('4xx de Wompi al crear -> REFUND_FAILURE con mensaje fijo, sin el texto del error', async () => {
    refundTransaction.mockRejectedValue(new WompiHttpError('Wompi refund 422: secreto-interno', 422))
    const { payload, log } = await correr()
    expect(payload).toEqual({
      result: 'REFUND_FAILURE',
      amount: 3000,
      pspReference: FALLIDO,
      message: 'Wompi rechazó la solicitud de reembolso',
    })
    expect(JSON.stringify(payload)).not.toContain('secreto-interno')
    expect(log.error).toHaveBeenCalled()
  })
  it('422 de validación con messages -> REFUND_FAILURE con el motivo de Wompi (B-2524)', async () => {
    const cuerpo = { error: { type: 'INPUT_VALIDATION_ERROR', messages: { transaction_id: ['La transacción no está aprobada'] } } }
    refundTransaction.mockRejectedValue(new WompiHttpError('Wompi refund 422: secreto-interno', 422, cuerpo))
    const { payload } = await correr()
    expect(payload).toEqual({
      result: 'REFUND_FAILURE',
      amount: 3000,
      pspReference: FALLIDO,
      message: `${M2C} transaction_id: La transacción no está aprobada`,
    })
    expect(JSON.stringify(payload)).not.toContain('secreto-interno')
  })
  it('4xx con cuerpo sin messages -> mensaje genérico (B-2524)', async () => {
    refundTransaction.mockRejectedValue(new WompiHttpError('x', 403, { error: { type: 'FORBIDDEN' } }))
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: 'Wompi rechazó la solicitud de reembolso' })
  })
  it.each([
    ['AbortError', Object.assign(new Error('secreto-interno'), { name: 'AbortError' })],
    ['fetch failed', new TypeError('fetch failed secreto-interno')],
    ['5xx', new WompiHttpError('Wompi refund 503: secreto-interno', 503)],
    ['429', new WompiHttpError('Wompi refund 429: secreto-interno', 429)],
    ['408', new WompiHttpError('Wompi refund 408: secreto-interno', 408)],
  ])('%s al crear -> no final: solo pspReference único sin id, sin filtrar el error', async (_n, error) => {
    refundTransaction.mockRejectedValue(error)
    const { payload, log } = await correr()
    expect(Object.keys(payload)).toEqual(['pspReference'])
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
    expect(esReferenciaSinId(payload.pspReference as string)).toBe(true)
    expect(JSON.stringify(payload)).not.toContain('secreto-interno')
    expect(log.error).toHaveBeenCalled()
  })
  it.each([401, 404])('%i al crear -> REFUND_FAILURE', async (status) => {
    refundTransaction.mockRejectedValue(new WompiHttpError(`Wompi refund ${status}: secreto-interno`, status))
    const { payload } = await correr()
    expect(payload).toMatchObject({ result: 'REFUND_FAILURE', amount: 3000 })
    expect(JSON.stringify(payload)).not.toContain('secreto-interno')
  })
  it('dos fallos sin id seguidos dan referencias distintas con el prefijo', async () => {
    refundTransaction.mockRejectedValue(new TypeError('fetch failed'))
    const a = (await correr()).payload.pspReference
    const b = (await correr()).payload.pspReference
    expect(a).toMatch(PREFIJO_SIN_ID)
    expect(b).toMatch(PREFIJO_SIN_ID)
    expect(a).not.toBe(b)
  })
  it('Wompi responde sin id al crear -> referencia única, no "undefined"', async () => {
    refundTransaction.mockResolvedValue({
      transaction_id: 'x',
      status: 'PENDING',
      amount_in_cents: 300000,
    })
    const { payload } = await correr()
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
    expect(getRefund).not.toHaveBeenCalled()
  })
  it('el log de error lleva el importe', async () => {
    refundTransaction.mockRejectedValue(new TypeError('fetch failed'))
    const { log } = await correr()
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ amount: 3000 }), expect.any(String))
  })
  it.each([
    ['AbortError', Object.assign(new Error('secreto-interno'), { name: 'AbortError' })],
    ['fetch failed', new TypeError('fetch failed secreto-interno')],
    ['4xx del sondeo', new WompiHttpError('Wompi getRefund 404', 404)],
  ])('%s en el sondeo tras crear -> no final con el pspReference del reembolso', async (_n, error) => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockRejectedValue(error)
    const { payload, log } = await correr()
    expect(payload).toEqual({ pspReference: '30954' })
    expect(payload).not.toHaveProperty('result')
    expect(JSON.stringify(payload)).not.toContain('secreto-interno')
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ refundId: '30954' }), expect.any(String))
  })
})

/** Llamada a Wompi que se cuelga (como un fetch sin respuesta) y solo termina si el plazo la aborta. */
// La señal es el último AbortSignal de los argumentos: `refundTransaction` lleva después la etiqueta (B-2856).
const ultimaSenal = (args: unknown[]) => args.filter((a) => a instanceof AbortSignal).at(-1) as AbortSignal
const colgada = (...args: unknown[]) => {
  const signal = ultimaSenal(args)
  return new Promise((_res, rej) => signal.addEventListener('abort', () => rej(signal.reason)))
}
/** Llamada que tarda `ms` y luego resuelve, salvo que el plazo la aborte antes. */
const tarda =
  (ms: number, valor: unknown) =>
  (...args: unknown[]) => {
    const signal = ultimaSenal(args)
    return new Promise((res, rej) => {
      const t = setTimeout(() => res(valor), ms)
      signal?.addEventListener('abort', () => (clearTimeout(t), rej(signal.reason)))
    })
  }

describe('transactionRefundHandler — plazo global bajo los 18 s de Saleor (B-1078)', () => {
  it('el plazo global es de 15 s, con margen bajo los 18 s de Saleor', () => {
    expect(PLAZO_GLOBAL_MS).toBe(15_000)
  })
  it('crear lento (3 s) + sondeo colgado -> responde dentro del plazo, sin result y con el id', async () => {
    refundTransaction.mockImplementation(tarda(3000, refund('PENDING')))
    getRefund.mockImplementation(colgada)
    const inicio = Date.now()
    const { payload } = await correr()
    expect(Date.now() - inicio).toBeLessThanOrEqual(PLAZO_GLOBAL_MS)
    expect(payload).toEqual({ pspReference: '30954' })
    expect(payload).not.toHaveProperty('result')
  })
  it('el plazo se agota durante la creación -> sin result y con referencia sin-id', async () => {
    refundTransaction.mockImplementation(colgada)
    const inicio = Date.now()
    const { payload } = await correr()
    expect(Date.now() - inicio).toBe(PLAZO_GLOBAL_MS)
    expect(payload).not.toHaveProperty('result')
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
    expect(getRefund).not.toHaveBeenCalled()
  })
  it('tras crear queda menos de un intervalo de plazo -> se omite espera y sondeo, respuesta no final con el id', async () => {
    refundTransaction.mockImplementation(tarda(PLAZO_GLOBAL_MS - 1000, refund('PENDING')))
    const { payload } = await correr()
    expect(getRefund).not.toHaveBeenCalled()
    expect(payload).toEqual({ pspReference: '30954' })
  })
  it('POST y sondeo reciben la misma señal de plazo; la consulta previa, una derivada (B-2686)', async () => {
    refundTransaction.mockResolvedValue(refund('PENDING'))
    getRefund.mockResolvedValue(refund('APPROVED'))
    await correr()
    expect(getRefund).toHaveBeenCalledWith('30954', refundTransaction.mock.calls[0][2])
    expect(getTransaction).toHaveBeenCalledWith(PSP, expect.any(AbortSignal))
    expect(getTransaction.mock.calls[0][1]).not.toBe(refundTransaction.mock.calls[0][2])
  })
  it('camino rápido: APPROVED inmediato sigue dando REFUND_SUCCESS', async () => {
    refundTransaction.mockResolvedValue(refund('APPROVED'))
    const { payload } = await correr()
    expect(payload).toEqual({
      result: 'REFUND_SUCCESS',
      amount: 3000,
      pspReference: '30954',
    })
  })
  it('un 4xx al crear sigue dando REFUND_FAILURE', async () => {
    refundTransaction.mockRejectedValue(new WompiHttpError('Wompi refund 422', 422))
    const { payload } = await correr()
    expect(payload).toMatchObject({ result: 'REFUND_FAILURE', amount: 3000 })
  })
  it('la verificación de firma tarda 4 s -> el plazo cubre también esa espera (restan 11 s) y responde antes de 15 s', async () => {
    vi.mocked(verifySaleorWebhook).mockImplementationOnce(() => new Promise((res) => setTimeout(res, 4000)) as never)
    refundTransaction.mockImplementation(colgada)
    const inicio = Date.now()
    const { payload } = await correr()
    expect(Date.now() - inicio).toBe(PLAZO_GLOBAL_MS)
    expect(payload).not.toHaveProperty('result')
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
  })
  it('la verificación consume todo el plazo -> no se llama a Wompi y responde no final sin-id', async () => {
    vi.mocked(verifySaleorWebhook).mockImplementationOnce(
      () => new Promise((res) => setTimeout(res, PLAZO_GLOBAL_MS + 500)) as never,
    )
    const { payload } = await correr()
    expect(refundTransaction).not.toHaveBeenCalled()
    expect(payload).not.toHaveProperty('result')
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
  })
  it('un aborto por plazo se registra como warn, no como error', async () => {
    refundTransaction.mockImplementation(colgada)
    const { log } = await correr()
    expect(log.error).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ amount: 3000 }), expect.any(String))
  })
})

describe('transactionRefundHandler — medios que Wompi no reembolsa por API (B-2686)', () => {
  beforeEach(() => {
    refundTransaction.mockResolvedValue(refund('APPROVED'))
  })

  it.each([
    ['PSE', { payment_method_type: 'PSE', payment_method: {} }, 'PSE'],
    ['NEQUI', { payment_method_type: 'NEQUI', payment_method: {} }, 'Nequi'],
    ['BANCOLOMBIA_TRANSFER', { payment_method_type: 'BANCOLOMBIA_TRANSFER' }, 'Botón Bancolombia'],
    ['BANCOLOMBIA_QR', { payment_method_type: 'BANCOLOMBIA_QR' }, 'QR Bancolombia'],
    ['CARD DEBIT', { payment_method: { extra: { card_type: 'DEBIT' } } }, 'tarjeta débito'],
    ['CARD debit', { payment_method: { extra: { card_type: 'debit' } } }, 'tarjeta débito'],
    ['otro medio saneado', { payment_method_type: 'otro medio <b>_x' }, 'OTROMEDIOB_X'],
  ])('%s -> REFUND_FAILURE con el motivo, sin llamar a /refunds', async (_n, extra, medio) => {
    getTransaction.mockResolvedValue(txn(extra))
    const { payload, log } = await correr()
    expect(refundTransaction).not.toHaveBeenCalled()
    expect(getRefund).not.toHaveBeenCalled()
    expect(payload).toEqual({ result: 'REFUND_FAILURE', amount: 3000, pspReference: FALLIDO, message: M1(medio) })
    expect((payload.message as string).length).toBeLessThanOrEqual(512)
    expect(log.warn).toHaveBeenCalled()
  })

  it('el mismo webhook reintentado responde lo mismo y sigue sin pedir nada (D4)', async () => {
    getTransaction.mockResolvedValue(txn({ payment_method_type: 'PSE' }))
    const { pspReference: pspA, ...a } = (await correr()).payload
    const { pspReference: pspB, ...b } = (await correr()).payload
    expect(b).toEqual(a)
    // B-2863: cada respuesta es un evento distinto en Saleor; la referencia no se repite.
    expect(pspA).not.toBe(pspB)
    expect(refundTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['sin liquidar (disbursement null)', { disbursement: null }],
    ['liquidada', { disbursement: { id: 'd1' } }],
  ])('CARD CREDIT %s -> POST y REFUND_SUCCESS', async (_n, extra) => {
    getTransaction.mockResolvedValue(txn(extra))
    const { payload } = await correr()
    expect(refundTransaction).toHaveBeenCalledTimes(1)
    expect(payload).toEqual({ result: 'REFUND_SUCCESS', amount: 3000, pspReference: '30954' })
  })

  it.each([
    ['CARD sin payment_method', { payment_method: undefined }],
    ['CARD sin extra', { payment_method: {} }],
    ['CARD con card_type no textual', { payment_method: { extra: { card_type: 7 } } }],
    ['CARD con card_type desconocido', { payment_method: { extra: { card_type: 'PREPAID' } } }],
    ['sin payment_method_type', { payment_method_type: undefined }],
    ['payment_method_type no textual', { payment_method_type: { a: 1 } }],
    ['payment_method_type vacío', { payment_method_type: '' }],
    ['id distinto', { id: 'otra', payment_method_type: 'PSE' }],
  ])('%s -> sin evidencia positiva: POST', async (_n, extra) => {
    getTransaction.mockResolvedValue(txn(extra))
    const { payload } = await correr()
    expect(refundTransaction).toHaveBeenCalledTimes(1)
    expect(payload).toMatchObject({ result: 'REFUND_SUCCESS' })
  })

  it.each([
    ['500', () => getTransaction.mockRejectedValue(new WompiHttpError('Wompi 500', 500))],
    ['404', () => getTransaction.mockRejectedValue(new WompiHttpError('Wompi 404', 404))],
    ['abort', () => getTransaction.mockRejectedValue(Object.assign(new Error('x'), { name: 'AbortError' }))],
    ['respuesta nula', () => getTransaction.mockResolvedValue(null)],
    [
      'método ausente',
      () =>
        vi.mocked(wompiClient).mockReturnValue({ refundTransaction, getRefund } as unknown as ReturnType<typeof wompiClient>),
    ],
  ])('consulta previa %s -> POST como antes', async (_n, preparar) => {
    preparar()
    const { payload } = await correr()
    expect(refundTransaction).toHaveBeenCalledTimes(1)
    expect(payload).toMatchObject({ result: 'REFUND_SUCCESS' })
  })

  it('si la consulta previa falla queda un warn sin el texto del error', async () => {
    getTransaction.mockRejectedValue(new SyntaxError('Unexpected token, "comprador@example.com" is not valid JSON'))
    const { log } = await correr()
    expect(log.warn).toHaveBeenCalledWith({ motivo: 'SyntaxError', status: undefined }, expect.any(String))
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])).not.toContain('comprador@')
  })

  it('el log de la consulta previa solo lleva medio, tipoTarjeta y desembolsada (B-1374)', async () => {
    getTransaction.mockResolvedValue(
      txn({
        customer_email: 'comprador@example.com',
        payment_method: { extra: { card_type: 'CREDIT', last_four: '4242', name: 'Persona' } },
        disbursement: { id: 'desembolso-privado' },
      }),
    )
    const { log } = await correr()
    expect(log.info).toHaveBeenCalledWith(
      { medio: 'CARD', tipoTarjeta: 'CREDIT', desembolsada: true },
      expect.any(String),
    )
    const todo = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])
    for (const dato of ['comprador@', '4242', 'Persona', 'desembolso-privado']) expect(todo).not.toContain(dato)
  })
})

describe('transactionRefundHandler — 422 de Wompi traducido (B-2686)', () => {
  const rechazo422 = (messages: unknown) =>
    new WompiHttpError('x', 422, { error: { type: 'INPUT_VALIDATION_ERROR', messages } })
  const noAprobada = { transaction_id: ['La transacción no está aprobada'] }

  it('transaction_id con crédito confirmado -> soporte de Wompi con el pspReference (B-3445)', async () => {
    refundTransaction.mockRejectedValue(rechazo422(noAprobada))
    const { payload } = await correr()
    expect(payload).toEqual({
      result: 'REFUND_FAILURE',
      amount: 3000,
      pspReference: FALLIDO,
      message: `${M2C} transaction_id: La transacción no está aprobada`,
    })
    expect(payload.message).toContain(`el id de transacción ${PSP} (`)
  })

  it('transaction_id con crédito Mastercard ya liquidado -> mismo texto que sin liquidar, sin «reintenta»', async () => {
    getTransaction.mockResolvedValue(
      txn({ payment_method: { extra: { card_type: 'CREDIT', brand: 'MASTERCARD' } }, disbursement: { id: 'd1' } }),
    )
    refundTransaction.mockRejectedValue(rechazo422(noAprobada))
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: `${M2C} transaction_id: La transacción no está aprobada` })
    expect(payload.message).not.toMatch(SIN_RESTOS)
  })

  it('transaction_id con crédito Visa sin liquidar -> mismo texto, sin los 3 días hábiles', async () => {
    getTransaction.mockResolvedValue(txn({ payment_method: { extra: { card_type: 'CREDIT', brand: 'VISA' } } }))
    refundTransaction.mockRejectedValue(rechazo422(noAprobada))
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: `${M2C} transaction_id: La transacción no está aprobada` })
    expect(payload.message).not.toMatch(SIN_RESTOS)
  })

  it.each([
    ['sin card_type (tarjeta)', () => getTransaction.mockResolvedValue(txn({ payment_method: {} }))],
    ['consulta fallida (medio desconocido)', () => getTransaction.mockRejectedValue(new WompiHttpError('Wompi 500', 500))],
  ])('transaction_id %s -> variante de desconocido (crédito por soporte, débito por transferencia)', async (_n, preparar) => {
    preparar()
    refundTransaction.mockRejectedValue(rechazo422(noAprobada))
    const { payload } = await correr()
    expectM2D(payload.message)
  })

  it('transaction_id con medio desconocido pero liquidado -> misma variante de desconocido, sin «aunque ya está liquidado»', async () => {
    getTransaction.mockResolvedValue(txn({ payment_method: {}, disbursement: { id: 'd1' } }))
    refundTransaction.mockRejectedValue(rechazo422(noAprobada))
    const { payload } = await correr()
    expectM2D(payload.message)
    expect(payload.message).not.toMatch(SIN_RESTOS)
  })

  it('un débito no llega a Wompi: se corta antes con el mensaje del medio (no la traducción del 422)', async () => {
    getTransaction.mockResolvedValue(txn({ payment_method: { extra: { card_type: 'DEBIT' } } }))
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: M1('tarjeta débito') })
    expect(refundTransaction).not.toHaveBeenCalled()
  })

  it('amount_in_cents -> M3', async () => {
    refundTransaction.mockRejectedValue(rechazo422({ amount_in_cents: ['Monto inválido'] }))
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: `${M3} amount_in_cents: Monto inválido` })
  })

  it.each([
    ['M2c', {}, 'transaction_id', M2C],
    ['M2c liquidado', { disbursement: { id: 'd1' } }, 'transaction_id', M2C],
    ['M2d', { payment_method: {} }, 'transaction_id', M2D],
    ['M3', {}, 'amount_in_cents', M3],
  ])('%s con un texto de Wompi larguísimo: no pasa de 512 y las frases fijas no se cortan', async (_n, extra, campo, fijo) => {
    getTransaction.mockResolvedValue(txn(extra))
    refundTransaction.mockRejectedValue(rechazo422({ [campo]: ['x'.repeat(2000)] }))
    const { payload } = await correr()
    expect((payload.message as string).startsWith(`${fijo} ${campo}: x`)).toBe(true)
    expect((payload.message as string).length).toBeLessThanOrEqual(512)
  })

  it('UNPROCESSABLE con reason -> genérico más la razón', async () => {
    refundTransaction.mockRejectedValue(
      new WompiHttpError('x', 422, { error: { type: 'UNPROCESSABLE', reason: 'Saldo insuficiente' } }),
    )
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: 'Wompi rechazó la solicitud de reembolso: Saldo insuficiente' })
  })

  it('422 «V1 refund API is not supported» -> REFUND_FAILURE con la razón de Wompi y sin reintento (B-2856)', async () => {
    const reason = 'V1 refund API is not supported in sandbox'
    refundTransaction.mockRejectedValue(new WompiHttpError('x', 422, { error: { type: 'UNPROCESSABLE', reason } }))
    const { payload } = await correr()
    expect(payload).toEqual({
      result: 'REFUND_FAILURE',
      amount: 3000,
      pspReference: FALLIDO,
      message: `Wompi rechazó la solicitud de reembolso: ${reason}`,
    })
    expect(refundTransaction).toHaveBeenCalledTimes(1)
    expect(getRefund).not.toHaveBeenCalled()
  })

  it('4xx sin cuerpo -> genérico', async () => {
    refundTransaction.mockRejectedValue(new WompiHttpError('x', 422))
    const { payload } = await correr()
    expect(payload).toMatchObject({ message: 'Wompi rechazó la solicitud de reembolso' })
  })
})

describe('transactionRefundHandler — la consulta previa dentro del plazo (B-2686)', () => {
  beforeEach(() => {
    // `AbortSignal.timeout` usa un reloj que los fake timers no controlan: se emula con ellos.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const ac = new AbortController()
      setTimeout(() => ac.abort(new DOMException('timeout', 'TimeoutError')), ms)
      return ac.signal
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('una consulta colgada se corta a los 4 s y el POST sigue con el plazo restante', async () => {
    getTransaction.mockImplementation(colgada)
    const inicio = Date.now()
    let postEnMs: number | undefined
    refundTransaction.mockImplementation((...args: unknown[]) => {
      postEnMs = Date.now() - inicio
      expect(ultimaSenal(args).aborted).toBe(false)
      return colgada(...args)
    })
    const { payload } = await correr()
    expect(postEnMs).toBe(4000)
    expect(Date.now() - inicio).toBeGreaterThanOrEqual(PLAZO_GLOBAL_MS)
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
    expect(payload).not.toHaveProperty('result')
  })

  it('si la consulta agota el plazo global no se llama a /refunds: no final sin-id', async () => {
    vi.mocked(verifySaleorWebhook).mockImplementationOnce(
      () => new Promise((res) => setTimeout(res, PLAZO_GLOBAL_MS - 1000)) as never,
    )
    getTransaction.mockImplementation(colgada)
    const { payload } = await correr()
    expect(refundTransaction).not.toHaveBeenCalled()
    expect(payload).not.toHaveProperty('result')
    expect(payload.pspReference).toMatch(PREFIJO_SIN_ID)
  })
})

describe('transactionRefundHandler — pspReference único en los REFUND_FAILURE sin reembolso (B-2863)', () => {
  // Saleor deduplica eventos por (transacción, pspReference, type): dos REFUND_FAILURE con psp nulo y distinto
  // importe chocan («already exists with different amount») y el operador ve ese error en vez del motivo.
  async function correrCon(body: Record<string, unknown>) {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
    log.child.mockReturnValue(log)
    const req = { rawBody: '{}', body, headers: {}, log } as unknown as FastifyRequest
    let payload: any
    const reply = { status: () => reply, send: (p: unknown) => ((payload = p), reply) }
    const promesa = transactionRefundHandler(req, reply as unknown as FastifyReply)
    await vi.runAllTimersAsync()
    await promesa
    return payload
  }

  it('dos fallos sobre la misma transacción (422 y medio no reembolsable, importes distintos) -> referencias distintas', async () => {
    refundTransaction.mockRejectedValue(new WompiHttpError('x', 422, { error: { type: 'UNPROCESSABLE', reason: 'r' } }))
    const a = await correrCon({ transaction: { id: 'T', pspReference: PSP }, action: { amount: 10000 } })
    getTransaction.mockResolvedValue(txn({ payment_method_type: 'PSE', payment_method: {} }))
    const b = await correrCon({ transaction: { id: 'T', pspReference: PSP }, action: { amount: 19000 } })
    expect(a).toMatchObject({ result: 'REFUND_FAILURE', amount: 10000 })
    expect(b).toMatchObject({ result: 'REFUND_FAILURE', amount: 19000 })
    expect(a.pspReference).toMatch(PREFIJO_FALLIDO)
    expect(b.pspReference).toMatch(PREFIJO_FALLIDO)
    expect(a.pspReference).not.toBe(b.pspReference)
    expect(esReferenciaSinId(a.pspReference)).toBe(false)
  })

  it('dos 422 seguidos con el mismo importe -> referencias distintas', async () => {
    refundTransaction.mockRejectedValue(new WompiHttpError('x', 422))
    const a = (await correr()).payload.pspReference
    const b = (await correr()).payload.pspReference
    expect(a).toMatch(PREFIJO_FALLIDO)
    expect(b).toMatch(PREFIJO_FALLIDO)
    expect(a).not.toBe(b)
  })

  it('payload sin pspReference -> REFUND_FAILURE con referencia sin-psp, sin llamar a Wompi', async () => {
    const payload = await correrCon({ transaction: { id: 'T', pspReference: '' }, action: { amount: 1000 } })
    expect(payload).toEqual({
      result: 'REFUND_FAILURE',
      amount: 1000,
      pspReference: expect.stringMatching(/^sin-psp:reembolso-fallido:[0-9a-f-]{36}$/),
      message: 'Sin pspReference',
    })
    expect(getTransaction).not.toHaveBeenCalled()
    expect(refundTransaction).not.toHaveBeenCalled()
  })

  it('un DECLINED de Wompi sigue llevando el id real del reembolso, no una referencia sintética', async () => {
    refundTransaction.mockResolvedValue(refund('DECLINED'))
    const { payload } = await correr()
    expect(payload.pspReference).toBe('30954')
  })
})
