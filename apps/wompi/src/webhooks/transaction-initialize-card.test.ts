import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))
vi.mock('../lib/wompi-client.js', () => ({ wompiClient: vi.fn() }))

import { wompiClient } from '../lib/wompi-client.js'
import type { CreateTransactionParams, WompiTransaction } from '../lib/wompi-client.js'
import { transactionInitializeHandler } from './transaction-initialize.js'

/**
 * B-707: CARD con token. Y, igual de importante, que PSE / NEQUI /
 * BANCOLOMBIA_TRANSFER / DAVIPLATA sigan mandando EXACTAMENTE lo de antes.
 */

/** Nombre y celular que el storefront manda en PSE (B-2451). */
const CLIENTE_PSE = { customer_full_name: 'Ana Pérez', customer_phone_number: '3001234567' }

const createTransaction = vi.fn<[CreateTransactionParams], Promise<WompiTransaction>>()
const getTransaction = vi.fn<[string, AbortSignal?], Promise<WompiTransaction>>()
const getAcceptanceToken = vi.fn<[], Promise<string>>()
const TOKEN = 'tok_test_12345_SECRETOCOMPLETO'

function crearRequest(cuerpo: unknown) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn(), trace: vi.fn(), child: vi.fn() }
  log.child.mockImplementation(() => log)
  const req = { rawBody: JSON.stringify(cuerpo), body: cuerpo, headers: { 'saleor-signature': 'x' }, log }
  return { req: req as unknown as FastifyRequest, log }
}

function crearReply() {
  const captura: { payload: unknown } = { payload: undefined }
  const reply = { status: () => reply, send: (p: unknown) => ((captura.payload = p), reply) }
  return { reply: reply as unknown as FastifyReply, captura }
}

function payload(data?: Record<string, unknown>, currency = 'COP') {
  return {
    transaction: { id: 'VHJhbnNhY3Rpb25JdGVtOjE=', pspReference: '' },
    action: { amount: 120_000, currency },
    sourceObject: { email: 'c@example.com' },
    ...(data ? { data } : {}),
  }
}

async function ejecutar(data?: Record<string, unknown>, currency?: string) {
  const { req, log } = crearRequest(payload(data, currency))
  const { reply, captura } = crearReply()
  await transactionInitializeHandler(req, reply)
  return { log, respuesta: captura.payload as Record<string, unknown> }
}

beforeEach(() => {
  vi.clearAllMocks()
  getAcceptanceToken.mockResolvedValue('acc-token')
  createTransaction.mockResolvedValue({
    id: 'wompi-1', status: 'PENDING', reference: 'r', amount_in_cents: 12_000_000, currency: 'COP',
    payment_method_type: 'CARD', redirect_url: 'https://x',
  })
  getTransaction.mockResolvedValue({
    id: 'wompi-1', status: 'PENDING', reference: 'r', amount_in_cents: 12_000_000, currency: 'COP',
    payment_method_type: 'PSE', payment_method: { extra: { async_payment_url: 'https://banco.example/pago' } },
  } as unknown as WompiTransaction)
  vi.mocked(wompiClient).mockReturnValue({ getAcceptanceToken, createTransaction, getTransaction } as unknown as ReturnType<typeof wompiClient>)
})

describe('transaction-initialize — CARD', () => {
  it('manda { type, token, installments } a Wompi', async () => {
    const { respuesta } = await ejecutar({ method: 'CARD', token: TOKEN, installments: 6 })
    expect(createTransaction.mock.calls[0][0].paymentMethod).toEqual({ type: 'CARD', token: TOKEN, installments: 6 })
    expect(respuesta.result).toBe('CHARGE_ACTION_REQUIRED')
  })

  it('informa a Saleor el medio de pago de la transacción creada (B-2862)', async () => {
    createTransaction.mockResolvedValueOnce({
      id: 'wompi-1', status: 'PENDING', reference: 'r', amount_in_cents: 12_000_000, currency: 'COP', redirect_url: 'https://x',
      payment_method_type: 'CARD', payment_method: { type: 'CARD', extra: { brand: 'VISA', last_four: '4242', card_type: 'CREDIT' } },
    } as unknown as WompiTransaction)
    const { respuesta } = await ejecutar({ method: 'CARD', token: TOKEN })
    expect(respuesta.paymentMethodDetails).toEqual({ type: 'CARD', name: 'Visa crédito', brand: 'Visa', lastDigits: '4242' })
  })

  it('usa 1 cuota si no vienen', async () => {
    await ejecutar({ method: 'CARD', token: TOKEN })
    expect(createTransaction.mock.calls[0][0].paymentMethod).toEqual({ type: 'CARD', token: TOKEN, installments: 1 })
  })

  it('ignora campos extra de data: no llegan a paymentMethod ni cambian monto/correo', async () => {
    await ejecutar({ method: 'CARD', token: TOKEN, installments: 2, amount: 1, customer_email: 'x@y.z', user_legal_id: '1' })
    const p = createTransaction.mock.calls[0][0]
    expect(p.paymentMethod).toEqual({ type: 'CARD', token: TOKEN, installments: 2 })
    expect(p.amountInCents).toBe(12_000_000)
    expect(p.customerEmail).toBe('c@example.com')
  })

  it.each([
    ['sin token', { method: 'CARD' }],
    ['token vacío', { method: 'CARD', token: '' }],
    ['token sin prefijo', { method: 'CARD', token: 'abc123' }],
    ['token no string', { method: 'CARD', token: 123 }],
    ['cuotas 0', { method: 'CARD', token: TOKEN, installments: 0 }],
    ['cuotas 37', { method: 'CARD', token: TOKEN, installments: 37 }],
    ['cuotas decimales', { method: 'CARD', token: TOKEN, installments: 2.5 }],
    ['cuotas string', { method: 'CARD', token: TOKEN, installments: '3' }],
  ])('%s → CHARGE_FAILURE sin llamar a Wompi', async (_t, data) => {
    const { respuesta } = await ejecutar(data)
    expect(respuesta).toMatchObject({ result: 'CHARGE_FAILURE', amount: 120_000 })
    expect(typeof respuesta.message).toBe('string')
    expect(getAcceptanceToken).not.toHaveBeenCalled()
    expect(createTransaction).not.toHaveBeenCalled()
  })

  it('no loguea el token completo (ni en éxito ni en rechazo)', async () => {
    const ok = await ejecutar({ method: 'CARD', token: TOKEN })
    const mal = await ejecutar({ method: 'CARD', token: TOKEN, installments: 99 })
    for (const { log } of [ok, mal]) {
      const todo = JSON.stringify(Object.values(log).flatMap((f) => (f as ReturnType<typeof vi.fn>).mock?.calls ?? []))
      expect(todo).not.toContain(TOKEN)
    }
  })

  it('la moneda no COP se rechaza igual que antes', async () => {
    const { respuesta } = await ejecutar({ method: 'CARD', token: TOKEN }, 'USD')
    expect(respuesta.result).toBe('CHARGE_FAILURE')
    expect(createTransaction).not.toHaveBeenCalled()
  })
})

describe('transaction-initialize — otros métodos sin cambios', () => {
  it('PSE', async () => {
    await ejecutar({ ...CLIENTE_PSE, method: 'PSE', token: TOKEN, installments: 3, user_legal_id: '10', financial_institution_code: '1007' })
    expect(createTransaction.mock.calls[0][0].paymentMethod).toEqual({
      type: 'PSE', user_type: 0, user_legal_id_type: 'CC', user_legal_id: '10',
      financial_institution_code: '1007', payment_description: 'Pago en Licona',
    })
  })
  it('PSE envía user_type entero: COMPANY -> 1, "1" -> 1, PERSON -> 0', async () => {
    await ejecutar({ ...CLIENTE_PSE, method: 'PSE', user_type: 'COMPANY' })
    await ejecutar({ ...CLIENTE_PSE, method: 'PSE', user_type: '1' })
    await ejecutar({ ...CLIENTE_PSE, method: 'PSE', user_type: 'PERSON' })
    expect(createTransaction.mock.calls.map((c) => c[0].paymentMethod?.user_type)).toEqual([1, 1, 0])
  })
  it('PSE con user_type inválido: CHARGE_FAILURE sin llamar a Wompi', async () => {
    const { respuesta } = await ejecutar({ ...CLIENTE_PSE, method: 'PSE', user_type: 'OTRO' })
    expect(respuesta.result).toBe('CHARGE_FAILURE')
    expect(createTransaction).not.toHaveBeenCalled()
  })
  it('BANCOLOMBIA_TRANSFER sigue enviando "PERSON" aunque llegue otro valor', async () => {
    await ejecutar({ method: 'BANCOLOMBIA_TRANSFER', user_type: 'COMPANY' })
    expect(createTransaction.mock.calls[0][0].paymentMethod?.user_type).toBe('PERSON')
  })
  it('NEQUI con y sin teléfono', async () => {
    await ejecutar({ method: 'NEQUI', phone_number: '3001234567' })
    await ejecutar({ method: 'NEQUI' })
    expect(createTransaction.mock.calls[0][0].paymentMethod).toEqual({ type: 'NEQUI', phone_number: '3001234567' })
    expect(createTransaction.mock.calls[1][0].paymentMethod).toEqual({ type: 'NEQUI' })
  })
  it('BANCOLOMBIA_TRANSFER (también el método por defecto)', async () => {
    await ejecutar({ method: 'BANCOLOMBIA_TRANSFER', token: 'basura' })
    await ejecutar()
    const esperado = { type: 'BANCOLOMBIA_TRANSFER', user_type: 'PERSON', payment_description: 'Pago en Licona' }
    expect(createTransaction.mock.calls[0][0].paymentMethod).toEqual(esperado)
    expect(createTransaction.mock.calls[1][0].paymentMethod).toEqual(esperado)
  })
  it('DAVIPLATA sigue por default { type }', async () => {
    await ejecutar({ method: 'DAVIPLATA', token: TOKEN })
    expect(createTransaction.mock.calls[0][0].paymentMethod).toEqual({ type: 'DAVIPLATA' })
  })
})

describe('transaction-initialize — URL del banco (PSE / BANCOLOMBIA_TRANSFER)', () => {
  const sinUrl = { id: 'wompi-1', status: 'PENDING', payment_method: { extra: {} } } as unknown as WompiTransaction
  const conUrl = (url: string) => ({ ...sinUrl, payment_method: { extra: { async_payment_url: url } } }) as unknown as WompiTransaction

  it.each(['PSE', 'BANCOLOMBIA_TRANSFER'])('%s: redirectUrl es la URL del banco', async (method) => {
    const { respuesta } = await ejecutar({ ...CLIENTE_PSE, method })
    expect(respuesta.result).toBe('CHARGE_ACTION_REQUIRED')
    expect(respuesta.data).toEqual({ redirectUrl: 'https://banco.example/pago', wompiTransactionId: 'wompi-1' })
  })
  it('obtiene la URL al segundo sondeo', async () => {
    vi.useFakeTimers()
    try {
      getTransaction.mockReset()
      getTransaction.mockResolvedValueOnce(sinUrl).mockResolvedValueOnce(conUrl('https://banco.example/2'))
      const p = ejecutar({ ...CLIENTE_PSE, method: 'PSE' })
      await vi.advanceTimersByTimeAsync(1500)
      const { respuesta } = await p
      expect((respuesta.data as { redirectUrl: string }).redirectUrl).toBe('https://banco.example/2')
      expect(getTransaction).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
  it('timeout del sondeo: cae a la URL de orden con warn, sin CHARGE_FAILURE', async () => {
    vi.useFakeTimers()
    try {
      getTransaction.mockReset()
      getTransaction.mockResolvedValue(sinUrl)
      const p = ejecutar({ method: 'BANCOLOMBIA_TRANSFER' })
      await vi.advanceTimersByTimeAsync(12_000)
      const { respuesta, log } = await p
      expect(respuesta.result).toBe('CHARGE_ACTION_REQUIRED')
      expect((respuesta.data as { redirectUrl: string }).redirectUrl).toBe('https://x')
      expect(log.warn).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
  it('URL no https: fallback a la URL de orden', async () => {
    getTransaction.mockResolvedValue(conUrl('http://banco.example/inseguro'))
    const { respuesta } = await ejecutar({ ...CLIENTE_PSE, method: 'PSE' })
    expect((respuesta.data as { redirectUrl: string }).redirectUrl).toBe('https://x')
  })
  it('estado final DECLINED durante el sondeo: CHARGE_FAILURE', async () => {
    getTransaction.mockResolvedValue({ ...sinUrl, status: 'DECLINED' } as WompiTransaction)
    const { respuesta } = await ejecutar({ ...CLIENTE_PSE, method: 'PSE' })
    expect(respuesta.result).toBe('CHARGE_FAILURE')
  })
  it('NEQUI y CARD no sondean', async () => {
    await ejecutar({ method: 'NEQUI' })
    await ejecutar({ method: 'CARD', token: TOKEN })
    expect(getTransaction).not.toHaveBeenCalled()
  })
})
