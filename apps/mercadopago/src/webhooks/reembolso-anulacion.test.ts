// B-430 parte 5 (B-2822): TRANSACTION_REFUND_REQUESTED y TRANSACTION_CANCELATION_REQUESTED con el interruptor
// encendido. Red solo a través de un `fetch` doble inyectado en el cliente: nunca la de verdad.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigPagos } from '../config.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import { pagoDeReferenciaSinId } from '../lib/referencia-reembolso.js'
import {
  MENSAJE_ANULACION_COBRADO,
  MENSAJE_ANULACION_FALLIDA,
  MENSAJE_ANULACION_SIN_PENDIENTE,
  MENSAJE_IMPORTE_INVALIDO,
  MENSAJE_MONEDA,
  MENSAJE_NO_DISPONIBLE,
  MENSAJE_PAGO_AJENO,
  MENSAJE_PAGO_NO_REEMBOLSABLE,
  MENSAJE_REEMBOLSO_EXCEDE,
  MENSAJE_REEMBOLSO_NO_APROBADO,
  MENSAJE_REEMBOLSO_RECHAZADO,
  MENSAJE_REEMBOLSO_SIN_IDENTIFICAR,
  MENSAJE_REEMBOLSO_SIN_PAGO,
  MENSAJE_REEMBOLSO_VARIOS_PAGOS,
} from '../lib/respuestas.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import { URL_API_MERCADOPAGO, type FetchFn } from '../mercadopago/cliente.js'
import { manejadoresSincronos } from './sincronos.js'

const verificar = vi.mocked(verifySaleorWebhook)

const ENCENDIDA: ConfigPagos = {
  activa: true,
  mercadopago: { accessToken: 'TEST-token-ficticio-0000', webhookSecret: 's', publicKey: 'p', appUrl: 'https://mp.example.test', storefrontUrl: 'https://t.example.test' },
}
const APAGADA: ConfigPagos = { activa: false }

const UUID = '5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f'
const TX_ID = Buffer.from(`TransactionItem:${UUID}`).toString('base64')
const REF = referenciaParaMercadoPago(TX_ID)
const PAGO_ID = '1234567890'

const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })
const pago = (extra: Record<string, unknown> = {}) => ({
  id: Number(PAGO_ID),
  status: 'approved',
  status_detail: 'accredited',
  external_reference: REF,
  transaction_amount: 120000,
  transaction_amount_refunded: 0,
  currency_id: 'COP',
  payment_type_id: 'credit_card',
  payer: { email: 'comprador@example.com' },
  ...extra,
})

type Ruta = 'pago' | 'reembolsar' | 'buscar' | 'cancelar'
type Red = Partial<Record<Ruta, (url: string) => Response | Promise<Response>>>

function fetchDoble(red: Red) {
  return vi.fn<Parameters<FetchFn>, Promise<Response>>((url, init) => {
    const u = String(url)
    const ruta: Ruta | undefined =
      init.method === 'POST' && /\/v1\/payments\/\d+\/refunds$/.test(u)
        ? 'reembolsar'
        : init.method === 'PUT' && /\/v1\/payments\/\d+$/.test(u)
          ? 'cancelar'
          : u.startsWith(`${URL_API_MERCADOPAGO}/v1/payments/search?`)
            ? 'buscar'
            : init.method === 'GET' && /\/v1\/payments\/\d+$/.test(u)
              ? 'pago'
              : undefined
    const r = ruta && red[ruta]
    return r ? Promise.resolve(r(u)) : Promise.reject(new TypeError('fetch failed'))
  })
}

const peticiones = (f: ReturnType<typeof fetchDoble>) =>
  f.mock.calls.map(([url, init]) => ({
    url: String(url),
    metodo: init.method,
    headers: new Headers(init.headers),
    cuerpo: init.body ? JSON.parse(String(init.body)) : undefined,
  }))

async function llamar(ruta: string, cuerpo: unknown, f: ReturnType<typeof fetchDoble>, config: ConfigPagos = ENCENDIDA) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: JSON.stringify(cuerpo), body: cuerpo, headers: { 'saleor-signature': 'x..y' }, log } as unknown as FastifyRequest
  const estado = { status: 200, body: undefined as unknown }
  const reply = {
    status(c: number) {
      estado.status = c
      return reply
    },
    send(b: unknown) {
      estado.body = b
      return reply
    },
  }
  await manejadoresSincronos(config, { fetchFn: f })[ruta]!(req, reply as unknown as FastifyReply)
  return { ...estado, log }
}

const REEMBOLSO = (amount: number | string = 120000, psp = PAGO_ID, currency: unknown = 'COP') => ({
  transaction: { id: TX_ID, pspReference: psp },
  action: { amount, currency },
})
const ANULACION = { transaction: { id: TX_ID, pspReference: 'pref-1' }, action: { amount: 120000, currency: 'COP' } }
const busqueda = (...results: unknown[]) => json({ results, paging: { total: results.length } })

beforeEach(() => {
  vi.clearAllMocks()
  verificar.mockResolvedValue(undefined)
})

describe('TRANSACTION_REFUND_REQUESTED encendido', () => {
  const ruta = RUTAS_WEBHOOKS.transactionRefund

  it('total aprobado → REFUND_SUCCESS con psp = id del reembolso; cuerpo vacío e idempotencia UUID', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 777, payment_id: 1, amount: 120000, status: 'approved' }, 201) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 120000, pspReference: '777' })
    const post = peticiones(f).find((p) => p.metodo === 'POST')!
    expect(post.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}/refunds`)
    expect(post.cuerpo).toEqual({})
    expect(post.headers.get('x-idempotency-key')).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('parcial → amount en pesos enteros (absorbe el ruido decimal de Saleor)', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 778, amount: 20000, status: 'approved' }, 201) })
    const r = await llamar(ruta, REEMBOLSO(20000.004), f)
    expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 20000.004, pspReference: '778' })
    expect(peticiones(f).find((p) => p.metodo === 'POST')!.cuerpo).toEqual({ amount: 20000 })
  })

  it('el saldo ya reembolsado convierte el resto en parcial, no en total', async () => {
    const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 20000 })), reembolsar: () => json({ id: 779, status: 'approved' }, 201) })
    await llamar(ruta, REEMBOLSO(100000), f)
    expect(peticiones(f).find((p) => p.metodo === 'POST')!.cuerpo).toEqual({ amount: 100000 })
  })

  it('cada petición lleva una clave de idempotencia distinta (dos parciales iguales no se funden)', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 1, status: 'approved' }, 201) })
    await llamar(ruta, REEMBOLSO(1000), f)
    await llamar(ruta, REEMBOLSO(1000), f)
    const claves = peticiones(f).filter((p) => p.metodo === 'POST').map((p) => p.headers.get('x-idempotency-key'))
    expect(new Set(claves).size).toBe(2)
  })

  it('importe mayor que el saldo reembolsable → REFUND_FAILURE sin pedir nada', async () => {
    const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 110000 })) })
    const r = await llamar(ruta, REEMBOLSO(20000), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 20000, message: MENSAJE_REEMBOLSO_EXCEDE })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it.each([
    ['ticket', /efectivo/],
    ['bank_transfer', /PSE/],
  ])('medio %s → REFUND_FAILURE con motivo claro, sin pedir nada a Mercado Pago', async (payment_type_id, motivo) => {
    const f = fetchDoble({ pago: () => json(pago({ payment_type_id })) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toMatchObject({ result: 'REFUND_FAILURE', amount: 120000 })
    expect((r.body as { message: string }).message).toMatch(motivo)
    expect((r.body as { pspReference?: string }).pspReference).toBeUndefined()
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('pago no aprobado (p. ej. refunded del todo) → REFUND_FAILURE sin pedir nada', async () => {
    const f = fetchDoble({ pago: () => json(pago({ status: 'refunded' })) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_PAGO_NO_REEMBOLSABLE })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('pago de otra referencia → REFUND_FAILURE + revisión humana, sin pedir nada', async () => {
    const f = fetchDoble({ pago: () => json(pago({ external_reference: 'saleor-otra' })) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_PAGO_AJENO })
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('la consulta previa falla → se intenta el reembolso, como parcial con importe explícito', async () => {
    const f = fetchDoble({ pago: () => json({}, 503), reembolsar: () => json({ id: 780, status: 'approved' }, 201) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 120000, pspReference: '780' })
    expect(peticiones(f).find((p) => p.metodo === 'POST')!.cuerpo).toEqual({ amount: 120000 })
  })

  it.each(['in_process', 'authorized', 'pending', 'estado_nuevo'])('reembolso %s → respuesta asíncrona (sin result) con el id del reembolso', async (status) => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 781, status }, 201) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ pspReference: '781' })
  })

  it.each(['rejected', 'cancelled'])('reembolso %s → REFUND_FAILURE con su psp', async (status) => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 782, status }, 201) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: '782', message: MENSAJE_REEMBOLSO_NO_APROBADO })
  })

  it('4xx al crear → REFUND_FAILURE fijo (no se movió dinero), sin el cuerpo de MP', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ message: 'Payment-too-old-to-be-refunded', cause: [{ code: 2024 }] }, 404) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_REEMBOLSO_RECHAZADO })
  })

  it.each([
    ['timeout/red', () => Promise.reject(new TypeError('fetch failed'))],
    ['5xx', () => json({}, 502)],
    ['429', () => json({}, 429)],
    ['2xx sin id', () => json({ status: 'approved' }, 201)],
  ])('%s al crear → estado desconocido: respuesta asíncrona con referencia sin id ÚNICA', async (_caso, respuesta) => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: respuesta })
    const r = await llamar(ruta, REEMBOLSO(), f)
    const body = r.body as Record<string, unknown>
    expect(body.result).toBeUndefined()
    expect(pagoDeReferenciaSinId(body.pspReference)).toBe(PAGO_ID)
    // La clave de la referencia es la X-Idempotency-Key enviada: rastreable.
    const clave = peticiones(f).find((p) => p.metodo === 'POST')!.headers.get('x-idempotency-key')
    expect(body.pspReference).toBe(`${PAGO_ID}:reembolso-sin-id:${clave}`)
  })

  // Revisión B-2822: `transactionEventReport` no cambia el psp de la transacción si ya lo tenía (la preferencia), así
  // que un cobro llegado por notificación o conciliación deja el psp de la PREFERENCIA. El pago se busca entonces por
  // external_reference.
  const PREF_ID = '202809963-920c288b-4ebb-40be-966f-700250fa5370'

  it.each([
    ['psp de la preferencia', PREF_ID],
    ['sin psp', ''],
  ])('%s → busca el pago aprobado por external_reference y reembolsa ESE pago', async (_caso, psp) => {
    const f = fetchDoble({
      buscar: () => busqueda(pago({ id: 42, status: 'rejected' }), pago()),
      reembolsar: () => json({ id: 790, status: 'approved' }, 201),
    })
    const r = await llamar(ruta, REEMBOLSO(120000, psp), f)
    expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 120000, pspReference: '790' })
    const post = peticiones(f).find((p) => p.metodo === 'POST')!
    expect(post.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}/refunds`)
    expect(post.cuerpo).toEqual({})
  })

  it('psp de la preferencia y ningún pago aprobado → REFUND_FAILURE sin pedir nada', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'rejected' })) })
    const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_REEMBOLSO_SIN_PAGO })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('psp de la preferencia y dos pagos aprobados → REFUND_FAILURE + revisión humana (no se adivina cuál)', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ id: 2 }), pago({ id: 1 })) })
    const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_REEMBOLSO_VARIOS_PAGOS })
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('psp de la preferencia y la búsqueda falla → REFUND_FAILURE «no se pudo identificar», nada se crea', async () => {
    const f = fetchDoble({ buscar: () => json({}, 503) })
    const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_REEMBOLSO_SIN_IDENTIFICAR })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('psp de la preferencia con un ID de transacción no derivable → REFUND_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, { transaction: { id: 'no-es-un-id', pspReference: PREF_ID }, action: { amount: 120000, currency: 'COP' } }, f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_REEMBOLSO_SIN_PAGO })
    expect(f).not.toHaveBeenCalled()
  })

  it('importe con decimales reales → REFUND_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, REEMBOLSO(100.5), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 100.5, message: MENSAJE_IMPORTE_INVALIDO })
    expect(f).not.toHaveBeenCalled()
  })

  it('moneda distinta de COP → REFUND_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, REEMBOLSO(1000, PAGO_ID, 'USD'), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 1000, message: MENSAJE_MONEDA })
    expect(f).not.toHaveBeenCalled()
  })

  it('apagada → respuesta fija «no disponible» sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, REEMBOLSO(), f, APAGADA)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, message: MENSAJE_NO_DISPONIBLE })
    expect(f).not.toHaveBeenCalled()
  })

  it('ningún log lleva el token, el email del pagador ni el cuerpo', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ message: 'x comprador@example.com' }, 400) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    const todo = JSON.stringify([r.log.info.mock.calls, r.log.warn.mock.calls, r.log.error.mock.calls, r.log.fatal.mock.calls])
    expect(todo).not.toMatch(/comprador@example\.com|TEST-token/)
  })
})

describe('TRANSACTION_CANCELATION_REQUESTED encendido', () => {
  const ruta = RUTAS_WEBHOOKS.transactionCancel

  it.each(['pending', 'in_process'])('pago %s → PUT status cancelled y CANCEL_SUCCESS con el id del pago', async (status) => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status })), cancelar: () => json(pago({ status: 'cancelled' })) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_SUCCESS', amount: 120000, pspReference: PAGO_ID })
    const put = peticiones(f).find((p) => p.metodo === 'PUT')!
    expect(put.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}`)
    expect(put.cuerpo).toEqual({ status: 'cancelled' })
    expect(put.headers.get('x-idempotency-key')).toBe(`cancelacion-${PAGO_ID}`)
  })

  it('pago aprobado → CANCEL_FAILURE «use un reembolso», sin PUT', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'approved' }), pago({ id: 2, status: 'pending' })) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_ANULACION_COBRADO })
    expect(peticiones(f).some((p) => p.metodo === 'PUT')).toBe(false)
  })

  it.each([[[]], [['authorized']], [['rejected', 'cancelled']]])('sin pagos pending/in_process (%j) → CANCEL_FAILURE, sin PUT', async (estados) => {
    const f = fetchDoble({ buscar: () => busqueda(...estados.map((status, i) => pago({ id: i + 1, status }))) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_ANULACION_SIN_PENDIENTE })
    expect(peticiones(f).some((p) => p.metodo === 'PUT')).toBe(false)
  })

  it('MP no deja el pago en cancelled → CANCEL_FAILURE', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending' })), cancelar: () => json(pago({ status: 'pending' })) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_ANULACION_FALLIDA })
  })

  it.each([
    ['búsqueda caída', { buscar: () => json({}, 503) }],
    ['PUT rechazado (400/2018)', { buscar: () => busqueda(pago({ status: 'pending' })), cancelar: () => json({ status: 400 }, 400) }],
    ['PUT sin respuesta', { buscar: () => busqueda(pago({ status: 'pending' })), cancelar: () => Promise.reject(new TypeError('fetch failed')) }],
  ] as Array<[string, Red]>)('%s → CANCEL_FAILURE fijo', async (_caso, red) => {
    const r = await llamar(ruta, ANULACION, fetchDoble(red))
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_ANULACION_FALLIDA })
  })

  it('dos pagos pendientes: cancela ambos; si uno falla → CANCEL_FAILURE + revisión humana', async () => {
    const f = fetchDoble({
      buscar: () => busqueda(pago({ id: 1, status: 'pending' }), pago({ id: 2, status: 'in_process' })),
      cancelar: (u) => (u.endsWith('/1') ? json(pago({ id: 1, status: 'cancelled' })) : json({}, 400)),
    })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_ANULACION_FALLIDA })
    expect(peticiones(f).filter((p) => p.metodo === 'PUT')).toHaveLength(2)
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('ID de transacción sin la forma esperada → CANCEL_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, { ...ANULACION, transaction: { id: 'no-es-un-id', pspReference: '' } }, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_ANULACION_FALLIDA })
    expect(f).not.toHaveBeenCalled()
  })

  it('apagada → respuesta fija «no disponible» sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, ANULACION, f, APAGADA)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, message: MENSAJE_NO_DISPONIBLE })
    expect(f).not.toHaveBeenCalled()
  })
})
