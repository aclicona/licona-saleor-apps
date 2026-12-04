import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { FastifyReply, FastifyRequest } from 'fastify'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))
vi.mock('../lib/wompi-client.js', () => ({ wompiClient: vi.fn() }))

import { wompiClient } from '../lib/wompi-client.js'
import { verifySaleorWebhook, SaleorWebhookError } from '@licona/webhook-utils'
import { transactionCancelHandler } from './transaction-cancel.js'
import { WompiHttpError } from '../lib/wompi-error.js'

const voidTransaction = vi.fn()
const PSP = '12084641-1791286722-99200'
const TEXTO_INTERNO = 'detalle-interno-secreto'
/** B-2877: todo CANCEL_FAILURE lleva una referencia sintética única (Saleor deduplica por psp + tipo). */
const PREFIJO_FALLIDA = /^12084641-1791286722-99200:anulacion-fallida:[0-9a-f-]{36}$/

async function correr(pspReference: string = PSP, amount = 3000) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = {
    rawBody: '{}',
    body: { transaction: { id: 'T', pspReference }, action: { amount } },
    headers: {},
    log,
  } as unknown as FastifyRequest
  let payload: any
  let status: number | undefined
  const reply = {
    status: (s: number) => ((status = s), reply),
    send: (p: unknown) => ((payload = p), reply),
  }
  await transactionCancelHandler(req, reply as unknown as FastifyReply)
  return { payload, status, log }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(wompiClient).mockReturnValue({ voidTransaction } as unknown as ReturnType<typeof wompiClient>)
})

describe('transactionCancelHandler (B-1072)', () => {
  it('anulación aceptada -> CANCEL_SUCCESS con el pspReference de la transacción', async () => {
    voidTransaction.mockResolvedValue({})
    const { payload } = await correr()
    // B-1080: la anulación recibe la señal del plazo global.
    expect(voidTransaction).toHaveBeenCalledWith(PSP, expect.any(AbortSignal))
    expect(payload).toEqual({ result: 'CANCEL_SUCCESS', amount: 3000, pspReference: PSP })
  })

  it('firma inválida -> 401 y no llama a Wompi', async () => {
    vi.mocked(verifySaleorWebhook).mockRejectedValueOnce(new Error('firma'))
    const { payload, status } = await correr()
    expect(status).toBe(401)
    expect(payload).toEqual({ error: 'Invalid signature' })
    expect(voidTransaction).not.toHaveBeenCalled()
  })

  it('firma inválida (SaleorWebhookError) también -> 401', async () => {
    vi.mocked(verifySaleorWebhook).mockRejectedValueOnce(new SaleorWebhookError('x', 'bad_signature' as never))
    const { status } = await correr()
    expect(status).toBe(401)
  })

  it('sin pspReference -> CANCEL_FAILURE con mensaje fijo', async () => {
    const { payload } = await correr('')
    expect(payload).toEqual({
      result: 'CANCEL_FAILURE',
      amount: 3000,
      pspReference: expect.stringMatching(/^sin-psp:anulacion-fallida:[0-9a-f-]{36}$/),
      message: 'Sin pspReference',
    })
    expect(voidTransaction).not.toHaveBeenCalled()
  })

  it('rechazo 4xx de Wompi -> CANCEL_FAILURE con mensaje fijo, sin texto interno', async () => {
    voidTransaction.mockRejectedValue(new WompiHttpError(TEXTO_INTERNO, 422))
    const { payload, log } = await correr()
    expect(payload.result).toBe('CANCEL_FAILURE')
    expect(payload.amount).toBe(3000)
    expect(payload.actions).toEqual(['REFUND']) // B-1089: el cobro sigue en pie
    expect(payload.pspReference).toMatch(PREFIJO_FALLIDA)
    expect(JSON.stringify(payload)).not.toContain(TEXTO_INTERNO)
    expect(log.error).toHaveBeenCalled()
  })

  it.each([
    ['timeout', Object.assign(new Error(TEXTO_INTERNO), { name: 'TimeoutError' })],
    ['abort', Object.assign(new Error(TEXTO_INTERNO), { name: 'AbortError' })],
    ['red', new TypeError(`fetch failed ${TEXTO_INTERNO}`)],
    ['5xx', new WompiHttpError(TEXTO_INTERNO, 503)],
    ['429', new WompiHttpError(TEXTO_INTERNO, 429)],
    ['408', new WompiHttpError(TEXTO_INTERNO, 408)],
  ])('%s -> respuesta no final (sin result) con pspReference, sin texto interno', async (_n, error) => {
    voidTransaction.mockRejectedValue(error)
    const { payload, log } = await correr()
    expect(payload).toEqual({ pspReference: PSP })
    expect(JSON.stringify(payload)).not.toContain(TEXTO_INTERNO)
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ err: error }), expect.any(String))
  })
})

describe('transactionCancelHandler — pspReference único en los CANCEL_FAILURE (B-2877)', () => {
  // Saleor deduplica eventos por (transacción, pspReference, type): dos CANCEL_FAILURE con psp nulo y distinto
  // importe chocan («already exists with different amount») y el operador ve ese error en vez del motivo.
  it('dos rechazos seguidos sobre la misma transacción (importes distintos) -> referencias distintas', async () => {
    voidTransaction.mockRejectedValue(new WompiHttpError('x', 422))
    const a = (await correr(PSP, 10000)).payload
    const b = (await correr(PSP, 19000)).payload
    expect(a).toMatchObject({ result: 'CANCEL_FAILURE', amount: 10000 })
    expect(b).toMatchObject({ result: 'CANCEL_FAILURE', amount: 19000 })
    expect(a.pspReference).toMatch(PREFIJO_FALLIDA)
    expect(b.pspReference).toMatch(PREFIJO_FALLIDA)
    expect(a.pspReference).not.toBe(b.pspReference)
  })

  it('dos fallos sin pspReference seguidos -> referencias sin-psp distintas y no vacías', async () => {
    const a = (await correr('', 10000)).payload.pspReference
    const b = (await correr('', 19000)).payload.pspReference
    expect(a).toMatch(/^sin-psp:anulacion-fallida:/)
    expect(b).toMatch(/^sin-psp:anulacion-fallida:/)
    expect(a).not.toBe(b)
  })
})
