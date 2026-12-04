import { describe, it, expect, vi, afterEach } from 'vitest'
import type { FastifyReply, FastifyRequest } from 'fastify'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))
vi.mock('../lib/wompi-client.js', () => ({ wompiClient: vi.fn() }))

import { verifySaleorWebhook } from '@licona/webhook-utils'
import { wompiClient } from '../lib/wompi-client.js'
import { PLAZO_GLOBAL_MS } from '../lib/plazo.js'
import { referenciaParaWompi } from '../lib/referencia.js'
import { transactionProcessHandler } from './transaction-process.js'

/** Resultado de `findTransactionsByReference` (solo se usa sin pspReference): lista o error. */
type Busqueda = Record<string, unknown>[] | Error

async function correr(estadoWompi: string | Error, pspReference = 'wompi-1', busqueda: Busqueda = []) {
  const getTransaction =
    estadoWompi instanceof Error
      ? vi.fn().mockRejectedValue(estadoWompi)
      : vi.fn().mockResolvedValue({ status: estadoWompi })
  const findTransactionsByReference =
    busqueda instanceof Error ? vi.fn().mockRejectedValue(busqueda) : vi.fn().mockResolvedValue(busqueda)
  vi.mocked(wompiClient).mockReturnValue({ getTransaction, findTransactionsByReference } as unknown as ReturnType<typeof wompiClient>)
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const body = { transaction: { id: 'T', pspReference }, action: { amount: 100 } }
  const req = { rawBody: '{}', body, headers: {}, log } as unknown as FastifyRequest
  let payload: any
  const reply = { status: () => reply, send: (p: unknown) => ((payload = p), reply) }
  await transactionProcessHandler(req, reply as unknown as FastifyReply)
  return { payload, log, getTransaction, findTransactionsByReference }
}

/** Transacción de Wompi hallada por reference: 100 COP = 10 000 centavos, como el `action.amount` de `correr`. */
const hallada = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'wompi-huerfana',
  status,
  reference: referenciaParaWompi('T'),
  amount_in_cents: 10_000,
  currency: 'COP',
  ...extra,
})

describe('transactionProcessHandler — actions (B-432)', () => {
  it('APPROVED responde CHARGE_SUCCESS con actions [REFUND]', async () => {
    expect((await correr('APPROVED')).payload).toMatchObject({ result: 'CHARGE_SUCCESS', actions: ['REFUND'] })
  })
  it('PENDING responde CHARGE_ACTION_REQUIRED con actions []', async () => {
    expect((await correr('PENDING')).payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', actions: [] })
  })
  it('DECLINED responde CHARGE_FAILURE con actions []', async () => {
    expect((await correr('DECLINED')).payload).toMatchObject({ result: 'CHARGE_FAILURE', actions: [] })
  })
  it('DECLINED conserva el pspReference en la respuesta', async () => {
    expect((await correr('DECLINED')).payload).toMatchObject({ result: 'CHARGE_FAILURE', pspReference: 'wompi-1' })
  })
})

describe('transactionProcessHandler — medio de pago para Saleor (B-2862)', () => {
  it('con la transacción de Wompi responde paymentMethodDetails de la tarjeta', async () => {
    const getTransaction = vi.fn().mockResolvedValue({
      status: 'APPROVED',
      payment_method_type: 'CARD',
      payment_method: { extra: { brand: 'MASTERCARD', last_four: '5100', card_type: 'DEBIT', exp_month: '01', exp_year: '30' } },
    })
    vi.mocked(wompiClient).mockReturnValue({ getTransaction } as unknown as ReturnType<typeof wompiClient>)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
    log.child.mockReturnValue(log)
    const req = { rawBody: '{}', body: { transaction: { id: 'T', pspReference: 'wompi-1' }, action: { amount: 100 } }, headers: {}, log } as unknown as FastifyRequest
    let payload: any
    const reply = { status: () => reply, send: (p: unknown) => ((payload = p), reply) }
    await transactionProcessHandler(req, reply as unknown as FastifyReply)
    expect(payload).toMatchObject({
      result: 'CHARGE_SUCCESS',
      paymentMethodDetails: { type: 'CARD', name: 'Mastercard débito', brand: 'Mastercard', lastDigits: '5100', expMonth: 1, expYear: 2030 },
    })
  })
  it('sin medio en la transacción de Wompi la respuesta no lleva paymentMethodDetails', async () => {
    expect((await correr('APPROVED')).payload).not.toHaveProperty('paymentMethodDetails')
  })
  it('hallada por reference (sin psp) también informa el medio', async () => {
    const { payload } = await correr('APPROVED', '', [hallada('APPROVED', { payment_method_type: 'PSE' })])
    expect(payload).toMatchObject({ result: 'CHARGE_SUCCESS', paymentMethodDetails: { type: 'OTHER', name: 'PSE' } })
  })
})

describe('transactionProcessHandler — fallo transitorio al consultar Wompi (B-1057)', () => {
  it('si getTransaction lanza responde CHARGE_ACTION_REQUIRED (no CHARGE_FAILURE) sin filtrar el error', async () => {
    const timeout = Object.assign(new Error('timeout secreto-interno'), { name: 'AbortError' })
    const res = (await correr(timeout)).payload
    expect(res).toMatchObject({
      result: 'CHARGE_ACTION_REQUIRED',
      amount: 100,
      pspReference: 'wompi-1',
      actions: [],
    })
    expect(res.message).not.toContain('secreto-interno')
    expect(res.message).not.toContain('AbortError')
  })
})

describe('transactionProcessHandler — sin pspReference tras un inicio ambiguo (B-2618)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  it('busca en Wompi por la referencia derivada del id de transacción', async () => {
    const { findTransactionsByReference, getTransaction } = await correr('APPROVED', '', [])
    expect(findTransactionsByReference).toHaveBeenCalledWith(referenciaParaWompi('T'), expect.anything())
    expect(getTransaction).not.toHaveBeenCalled()
  })
  it('APPROVED hallada con importe correcto responde CHARGE_SUCCESS con su pspReference y actions [REFUND]', async () => {
    const { payload } = await correr('APPROVED', '', [hallada('APPROVED')])
    expect(payload).toEqual({ result: 'CHARGE_SUCCESS', amount: 100, pspReference: 'wompi-huerfana', actions: ['REFUND'] })
  })
  it('PENDING hallada responde CHARGE_ACTION_REQUIRED con su pspReference', async () => {
    const { payload } = await correr('APPROVED', '', [hallada('PENDING')])
    expect(payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', pspReference: 'wompi-huerfana', actions: [] })
  })
  it('DECLINED hallada responde CHARGE_FAILURE con su pspReference (rechazo con prueba)', async () => {
    const { payload } = await correr('APPROVED', '', [hallada('DECLINED')])
    expect(payload).toMatchObject({ result: 'CHARGE_FAILURE', pspReference: 'wompi-huerfana', actions: [] })
  })
  it.each(['ERROR', 'VOIDED'])('%s hallada responde CHARGE_FAILURE con su pspReference', async (estado) => {
    const { payload } = await correr('APPROVED', '', [hallada(estado)])
    expect(payload).toMatchObject({ result: 'CHARGE_FAILURE', pspReference: 'wompi-huerfana', actions: [] })
  })
  it('con el plazo ya agotado no consulta Wompi y responde CHARGE_ACTION_REQUIRED sin pspReference', async () => {
    vi.useFakeTimers()
    vi.mocked(verifySaleorWebhook).mockImplementationOnce(() => new Promise((res) => setTimeout(res, PLAZO_GLOBAL_MS + 1)) as never)
    const promesa = correr('APPROVED', '', [hallada('APPROVED')])
    await vi.runAllTimersAsync()
    const { payload, findTransactionsByReference } = await promesa
    expect(findTransactionsByReference).not.toHaveBeenCalled()
    expect(payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', amount: 100, actions: [] })
    expect(payload).not.toHaveProperty('pspReference')
  })
  it('cero coincidencias responde CHARGE_ACTION_REQUIRED sin pspReference (nunca CHARGE_FAILURE)', async () => {
    const { payload } = await correr('APPROVED', '', [])
    expect(payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', amount: 100, actions: [] })
    expect(payload).not.toHaveProperty('pspReference')
    expect(payload.message).toEqual(expect.any(String))
  })
  it('varias coincidencias responde CHARGE_ACTION_REQUIRED sin pspReference', async () => {
    const { payload } = await correr('APPROVED', '', [hallada('APPROVED'), hallada('DECLINED', { id: 'otra' })])
    expect(payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', actions: [] })
    expect(payload).not.toHaveProperty('pspReference')
  })
  it('importe distinto responde CHARGE_ACTION_REQUIRED sin pspReference y pide revisión humana', async () => {
    const { payload, log } = await correr('APPROVED', '', [hallada('APPROVED', { amount_in_cents: 999 })])
    expect(payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', actions: [] })
    expect(payload).not.toHaveProperty('pspReference')
    expect(log.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('revisión humana'))
  })
  it('si la búsqueda lanza responde CHARGE_ACTION_REQUIRED sin filtrar el error', async () => {
    const { payload } = await correr('APPROVED', '', Object.assign(new Error('timeout secreto-interno'), { name: 'AbortError' }))
    expect(payload).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', amount: 100, actions: [] })
    expect(payload).not.toHaveProperty('pspReference')
    expect(payload.message).not.toContain('secreto-interno')
  })
})
