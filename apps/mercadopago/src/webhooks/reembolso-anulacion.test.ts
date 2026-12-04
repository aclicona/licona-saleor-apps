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
  MENSAJE_PAGO_SIN_VERIFICAR,
  MENSAJE_SIN_CLAVE_IDEMPOTENCIA,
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

type Ruta = 'pago' | 'reembolsar' | 'listar' | 'buscar' | 'cancelar' | 'vencer'
type Red = Partial<Record<Ruta, (url: string) => Response | Promise<Response>>>

function fetchDoble(red: Red) {
  return vi.fn<Parameters<FetchFn>, Promise<Response>>((url, init) => {
    const u = String(url)
    const ruta: Ruta | undefined =
      init.method === 'PUT' && u.startsWith(`${URL_API_MERCADOPAGO}/checkout/preferences/`)
        ? 'vencer'
        : init.method === 'POST' && /\/v1\/payments\/\d+\/refunds$/.test(u)
        ? 'reembolsar'
        : init.method === 'GET' && /\/v1\/payments\/\d+\/refunds$/.test(u)
        ? 'listar'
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

async function llamar(ruta: string, cuerpo: unknown, f: ReturnType<typeof fetchDoble>, config: ConfigPagos = ENCENDIDA, ahora?: () => Date) {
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
  await manejadoresSincronos(config, { fetchFn: f, ahora })[ruta]!(req, reply as unknown as FastifyReply)
  return { ...estado, log }
}

/** `llamar` con un reloj fijo (B-2846: vigencia de la preferencia en la anulación). */
const llamarCon = (ruta: string, cuerpo: unknown, f: ReturnType<typeof fetchDoble>, ahora: () => Date) => llamar(ruta, cuerpo, f, ENCENDIDA, ahora)

/** `idempotencyKey` del evento de Saleor 3.23: los reintentos de entrega de Saleor traen la MISMA (H1). */
const CLAVE_SALEOR = '0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a'
const REEMBOLSO = (amount: number | string = 120000, psp = PAGO_ID, currency: unknown = 'COP', idempotencyKey: unknown = CLAVE_SALEOR) => ({
  transaction: { id: TX_ID, pspReference: psp },
  action: { amount, currency },
  idempotencyKey,
})
const ANULACION = { transaction: { id: TX_ID, pspReference: 'pref-1' }, action: { amount: 120000, currency: 'COP' }, idempotencyKey: CLAVE_SALEOR }
/** B-2877: todo REFUND/CANCEL_FAILURE sin psp de Mercado Pago lleva una referencia sintética única (Saleor deduplica por psp + tipo). */
const R_FALLIDO = expect.stringMatching(/:reembolso-fallido:[0-9a-f-]{36}$/)
const A_FALLIDA = expect.stringMatching(/:anulacion-fallida:[0-9a-f-]{36}$/)
const busqueda = (...results: unknown[]) => json({ results, paging: { total: results.length } })

beforeEach(() => {
  vi.clearAllMocks()
  verificar.mockResolvedValue(undefined)
})

describe('TRANSACTION_REFUND_REQUESTED encendido', () => {
  const ruta = RUTAS_WEBHOOKS.transactionRefund
  const PREF_ID = '202809963-920c288b-4ebb-40be-966f-700250fa5370'

  it('total aprobado → REFUND_SUCCESS con psp = id del reembolso; cuerpo vacío e idempotencia UUID', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 777, payment_id: 1, amount: 120000, status: 'approved' }, 201) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 120000, pspReference: '777' })
    const post = peticiones(f).find((p) => p.metodo === 'POST')!
    expect(post.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}/refunds`)
    expect(post.cuerpo).toEqual({})
    expect(post.headers.get('x-idempotency-key')).toBe(`reembolso-${CLAVE_SALEOR}`)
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

  it('H1: un reintento de entrega de Saleor (misma idempotencyKey) envía la MISMA X-Idempotency-Key; una petición nueva, otra', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 1, status: 'approved' }, 201) })
    await llamar(ruta, REEMBOLSO(1000), f)
    await llamar(ruta, REEMBOLSO(1000), f)
    await llamar(ruta, REEMBOLSO(1000, PAGO_ID, 'COP', 'otra-clave-0001'), f)
    const claves = peticiones(f).filter((p) => p.metodo === 'POST').map((p) => p.headers.get('x-idempotency-key'))
    expect(claves).toEqual([`reembolso-${CLAVE_SALEOR}`, `reembolso-${CLAVE_SALEOR}`, 'reembolso-otra-clave-0001'])
  })

  it.each([
    ['ausente', undefined],
    ['vacía', ''],
    ['con caracteres fuera del alfabeto', 'clave con espacios'],
    ['demasiado larga', 'a'.repeat(129)],
    ['no texto', 42],
  ])('H1: idempotencyKey %s → REFUND_FAILURE sin red (no se fabrica una clave)', async (_caso, clave) => {
    const f = fetchDoble({})
    const { idempotencyKey: _sin, ...base } = REEMBOLSO()
    const r = await llamar(ruta, clave === undefined ? base : { ...base, idempotencyKey: clave }, f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_SIN_CLAVE_IDEMPOTENCIA })
    expect(f).not.toHaveBeenCalled()
  })


  it.each([
    ['ticket', /efectivo/],
    ['bank_transfer', /PSE/],
  ])('medio %s → REFUND_FAILURE con motivo claro, sin pedir nada a Mercado Pago', async (payment_type_id, motivo) => {
    const f = fetchDoble({ pago: () => json(pago({ payment_type_id })) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toMatchObject({ result: 'REFUND_FAILURE', amount: 120000 })
    expect((r.body as { message: string }).message).toMatch(motivo)
    // B-2877: sin reembolso en Mercado Pago, referencia sintética (no un id de MP).
    expect((r.body as { pspReference?: string }).pspReference).toEqual(R_FALLIDO)
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it.each(['pending', 'rejected', 'cancelled'])('pago %s (nunca cobrado) → REFUND_FAILURE sin pedir nada', async (status) => {
    const f = fetchDoble({ pago: () => json(pago({ status })) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_NO_REEMBOLSABLE })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  // B-2846 (N1): el reembolso se creó y quedó approved, pero la respuesta a Saleor salió 5xx. Saleor reintenta con la
  // MISMA idempotencyKey y la consulta previa ya ve el pago refunded / sin saldo. Antes se respondía un REFUND_FAILURE
  // falso sin llegar al POST; ahora se repite el POST con la misma X-Idempotency-Key y decide Mercado Pago.
  describe('B-2846: reintento de Saleor tras un reembolso ya creado', () => {
    const clavePost = (f: ReturnType<typeof fetchDoble>) => peticiones(f).find((p) => p.metodo === 'POST')?.headers.get('x-idempotency-key')
    /** Revisión de seguridad: solo se repite el POST si MP ya tiene un reembolso de EXACTAMENTE ese importe. */
    const yaReembolsado = (amount: number, status = 'approved') => () => json([{ id: 900, payment_id: Number(PAGO_ID), amount, status }])
    const hayPost = (f: ReturnType<typeof fetchDoble>) => peticiones(f).some((p) => p.metodo === 'POST')

    it('pago ya refunded del todo → POST total con la misma clave; MP repite el reembolso → REFUND_SUCCESS real', async () => {
      const f = fetchDoble({
        pago: () => json(pago({ status: 'refunded', transaction_amount_refunded: 120000 })),
        listar: yaReembolsado(120000),
        reembolsar: () => json({ id: 777, payment_id: Number(PAGO_ID), amount: 120000, status: 'approved' }, 201),
      })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 120000, pspReference: '777' })
      const post = peticiones(f).find((p) => p.metodo === 'POST')!
      expect(post.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}/refunds`)
      expect(post.cuerpo).toEqual({})
      expect(clavePost(f)).toBe(`reembolso-${CLAVE_SALEOR}`)
    })

    it('pago ya refunded y MP rechaza el POST (4xx) → REFUND_FAILURE con el mensaje del rechazo original', async () => {
      const f = fetchDoble({
        pago: () => json(pago({ status: 'refunded', transaction_amount_refunded: 120000 })),
        listar: yaReembolsado(120000),
        reembolsar: () => json({ message: 'Payment already refunded' }, 400),
      })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_NO_REEMBOLSABLE })
      expect(clavePost(f)).toBe(`reembolso-${CLAVE_SALEOR}`)
    })

    it('importe mayor que el saldo → POST parcial con la misma clave; MP repite el reembolso → REFUND_SUCCESS', async () => {
      const f = fetchDoble({
        pago: () => json(pago({ transaction_amount_refunded: 110000 })),
        listar: yaReembolsado(20000),
        reembolsar: () => json({ id: 801, amount: 20000, status: 'approved' }, 201),
      })
      const r = await llamar(ruta, REEMBOLSO(20000), f)
      expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 20000, pspReference: '801' })
      expect(peticiones(f).find((p) => p.metodo === 'POST')!.cuerpo).toEqual({ amount: 20000 })
      expect(clavePost(f)).toBe(`reembolso-${CLAVE_SALEOR}`)
    })

    it('importe mayor que el saldo y MP rechaza (4xx) → REFUND_FAILURE «supera lo que queda»', async () => {
      const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 110000 })), listar: yaReembolsado(20000), reembolsar: () => json({}, 400) })
      const r = await llamar(ruta, REEMBOLSO(20000), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 20000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_EXCEDE })
    })

    it('un saldo parcial ya reembolsado NUNCA se convierte en total: el reintento manda amount explícito', async () => {
      // Pedido = cobrado con 20000 ya devueltos: un POST sin amount devolvería el resto (100000) y Saleor registraría 120000.
      const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 20000 })), listar: yaReembolsado(120000), reembolsar: () => json({}, 400) })
      const r = await llamar(ruta, REEMBOLSO(120000), f)
      expect(peticiones(f).find((p) => p.metodo === 'POST')!.cuerpo).toEqual({ amount: 120000 })
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_EXCEDE })
    })

    it('MP devuelve un reembolso con OTRO importe → REFUND_FAILURE original + revisión humana (no se adopta)', async () => {
      const f = fetchDoble({
        pago: () => json(pago({ status: 'refunded', transaction_amount_refunded: 120000 })),
        listar: yaReembolsado(120000),
        reembolsar: () => json({ id: 802, amount: 5000, status: 'approved' }, 201),
      })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_NO_REEMBOLSABLE })
      expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    })

    it('reintento con 5xx al crear → estado desconocido: asíncrona con referencia sin id (la conciliación lo casa)', async () => {
      const f = fetchDoble({ pago: () => json(pago({ status: 'refunded', transaction_amount_refunded: 120000 })), listar: yaReembolsado(120000), reembolsar: () => json({}, 502) })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ pspReference: `${PAGO_ID}:reembolso-sin-id:${CLAVE_SALEOR}` })
    })

    it('psp de la preferencia y el único pago ya refunded → POST sobre ese pago con la misma clave → REFUND_SUCCESS', async () => {
      const f = fetchDoble({
        buscar: () => busqueda(pago({ id: 42, status: 'rejected' }), pago({ status: 'refunded', transaction_amount_refunded: 120000 })),
        listar: yaReembolsado(120000),
        reembolsar: () => json({ id: 803, amount: 120000, status: 'approved' }, 201),
      })
      const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
      expect(r.body).toEqual({ result: 'REFUND_SUCCESS', amount: 120000, pspReference: '803' })
      expect(peticiones(f).find((p) => p.metodo === 'POST')!.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}/refunds`)
      expect(clavePost(f)).toBe(`reembolso-${CLAVE_SALEOR}`)
    })

    it('psp de la preferencia, pago ya refunded y MP rechaza (4xx) → REFUND_FAILURE «no hay un pago aprobado»', async () => {
      const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'refunded', transaction_amount_refunded: 120000 })), listar: yaReembolsado(120000), reembolsar: () => json({}, 400) })
      const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_SIN_PAGO })
    })

    it('psp de la preferencia con DOS pagos refunded → REFUND_FAILURE sin POST (no se adivina cuál)', async () => {
      const f = fetchDoble({ buscar: () => busqueda(pago({ id: 2, status: 'refunded' }), pago({ id: 1, status: 'refunded' })) })
      const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_SIN_PAGO })
      expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
    })

    it('pago ajeno ya refunded → REFUND_FAILURE «ajeno» SIN POST (la pertenencia se comprueba antes)', async () => {
      const f = fetchDoble({ pago: () => json(pago({ status: 'refunded', external_reference: 'saleor-otra' })), reembolsar: () => json({ id: 1, status: 'approved' }, 201) })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_AJENO })
      expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
    })

    it('pago ajeno con importe mayor que el saldo → REFUND_FAILURE «ajeno» SIN POST', async () => {
      const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 110000, external_reference: 'saleor-otra' })) })
      const r = await llamar(ruta, REEMBOLSO(20000), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 20000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_AJENO })
      expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
    })

    it('importe mayor que el saldo SIN un reembolso de ese importe en MP → REFUND_FAILURE «supera» sin POST', async () => {
      const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 110000 })), listar: yaReembolsado(110000), reembolsar: () => json({ id: 1, amount: 20000, status: 'approved' }, 201) })
      const r = await llamar(ruta, REEMBOLSO(20000), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 20000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_EXCEDE })
      expect(hayPost(f)).toBe(false)
    })

    it.each(['rejected', 'cancelled'])('el reembolso de ese importe está %s → no cuenta: REFUND_FAILURE sin POST', async (status) => {
      const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 110000 })), listar: yaReembolsado(20000, status), reembolsar: () => json({ id: 1, amount: 20000, status: 'approved' }, 201) })
      const r = await llamar(ruta, REEMBOLSO(20000), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 20000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_EXCEDE })
      expect(hayPost(f)).toBe(false)
    })

    it.each([
      ['503', () => json({}, 503)],
      ['sin respuesta', () => Promise.reject(new TypeError('fetch failed'))],
      ['forma inesperada', () => json({ id: 1 })],
    ])('la consulta de reembolsos falla (%s) → REFUND_FAILURE original sin POST (lado seguro)', async (_caso, respuesta) => {
      const f = fetchDoble({ pago: () => json(pago({ transaction_amount_refunded: 110000 })), listar: respuesta, reembolsar: () => json({ id: 1, amount: 20000, status: 'approved' }, 201) })
      const r = await llamar(ruta, REEMBOLSO(20000), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 20000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_EXCEDE })
      expect(hayPost(f)).toBe(false)
    })

    it('pago refunded sin un reembolso del importe pedido (devuelto por otra vía) → REFUND_FAILURE sin POST', async () => {
      const f = fetchDoble({ pago: () => json(pago({ status: 'refunded', transaction_amount_refunded: 120000 })), listar: () => json([]), reembolsar: () => json({ id: 1, amount: 120000, status: 'approved' }, 201) })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_NO_REEMBOLSABLE })
      expect(hayPost(f)).toBe(false)
    })

    it('LOW: el reembolso repetido llega sin amount numérico → no se adopta: REFUND_FAILURE + revisión humana', async () => {
      const f = fetchDoble({
        pago: () => json(pago({ status: 'refunded', transaction_amount_refunded: 120000 })),
        listar: yaReembolsado(120000),
        reembolsar: () => json({ id: 804, status: 'approved' }, 201),
      })
      const r = await llamar(ruta, REEMBOLSO(), f)
      expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_NO_REEMBOLSABLE })
      expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    })
  })

  it('pago de otra referencia → REFUND_FAILURE + revisión humana, sin pedir nada', async () => {
    const f = fetchDoble({ pago: () => json(pago({ external_reference: 'saleor-otra' })) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_AJENO })
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it.each([
    ['503', () => json({}, 503)],
    ['sin respuesta', () => Promise.reject(new TypeError('fetch failed'))],
  ])('M2: la consulta previa falla (%s) → REFUND_FAILURE «no se pudo verificar», sin mover dinero', async (_caso, respuesta) => {
    const f = fetchDoble({ pago: respuesta, reembolsar: () => json({ id: 780, status: 'approved' }, 201) })
    const r = await llamar(ruta, REEMBOLSO(), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_PAGO_SIN_VERIFICAR })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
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
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_RECHAZADO })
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
    // La clave de la referencia es la idempotencyKey de Saleor (la de la X-Idempotency-Key enviada): un reintento de
    // entrega de Saleor produce la MISMA referencia.
    expect(peticiones(f).find((p) => p.metodo === 'POST')!.headers.get('x-idempotency-key')).toBe(`reembolso-${CLAVE_SALEOR}`)
    expect(body.pspReference).toBe(`${PAGO_ID}:reembolso-sin-id:${CLAVE_SALEOR}`)
  })

  // Revisión B-2822: `transactionEventReport` no cambia el psp de la transacción si ya lo tenía (la preferencia), así
  // que un cobro llegado por notificación o conciliación deja el psp de la PREFERENCIA. El pago se busca entonces por
  // external_reference (`PREF_ID`, arriba).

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
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_SIN_PAGO })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('psp de la preferencia y dos pagos aprobados → REFUND_FAILURE + revisión humana (no se adivina cuál)', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ id: 2 }), pago({ id: 1 })) })
    const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_VARIOS_PAGOS })
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('psp de la preferencia y la búsqueda falla → REFUND_FAILURE «no se pudo identificar», nada se crea', async () => {
    const f = fetchDoble({ buscar: () => json({}, 503) })
    const r = await llamar(ruta, REEMBOLSO(120000, PREF_ID), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_SIN_IDENTIFICAR })
    expect(peticiones(f).some((p) => p.metodo === 'POST')).toBe(false)
  })

  it('psp de la preferencia con un ID de transacción no derivable → REFUND_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, { transaction: { id: 'no-es-un-id', pspReference: PREF_ID }, action: { amount: 120000, currency: 'COP' }, idempotencyKey: CLAVE_SALEOR }, f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_REEMBOLSO_SIN_PAGO })
    expect(f).not.toHaveBeenCalled()
  })

  it('importe con decimales reales → REFUND_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, REEMBOLSO(100.5), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 100.5, pspReference: R_FALLIDO, message: MENSAJE_IMPORTE_INVALIDO })
    expect(f).not.toHaveBeenCalled()
  })

  it('moneda distinta de COP → REFUND_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, REEMBOLSO(1000, PAGO_ID, 'USD'), f)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 1000, pspReference: R_FALLIDO, message: MENSAJE_MONEDA })
    expect(f).not.toHaveBeenCalled()
  })

  it('apagada → respuesta fija «no disponible» sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, REEMBOLSO(), f, APAGADA)
    expect(r.body).toEqual({ result: 'REFUND_FAILURE', amount: 120000, pspReference: R_FALLIDO, message: MENSAJE_NO_DISPONIBLE })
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
  const PREF_VENCIDA = { id: 'pref-1', init_point: 'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=pref-1' }
  const putsPago = (f: ReturnType<typeof fetchDoble>) => peticiones(f).filter((p) => p.metodo === 'PUT' && p.url.includes('/v1/payments/'))

  it.each(['pending', 'in_process'])('pago %s → PUT status cancelled y CANCEL_SUCCESS con el id del pago', async (status) => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status })), cancelar: () => json(pago({ status: 'cancelled' })), vencer: () => json(PREF_VENCIDA) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_SUCCESS', amount: 120000, pspReference: PAGO_ID })
    const put = putsPago(f)[0]!
    expect(put.url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}`)
    expect(put.cuerpo).toEqual({ status: 'cancelled' })
    expect(put.headers.get('x-idempotency-key')).toBe(`cancelacion-${CLAVE_SALEOR}-${PAGO_ID}`)
  })

  it('M1: antes de CANCEL_SUCCESS vence la preferencia (PUT expires + expiration_date_to = ahora) y luego anula', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending' })), cancelar: () => json(pago({ status: 'cancelled' })), vencer: () => json(PREF_VENCIDA) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toMatchObject({ result: 'CANCEL_SUCCESS' })
    const ps = peticiones(f).filter((p) => p.metodo === 'PUT')
    expect(ps.map((p) => p.url)).toEqual([`${URL_API_MERCADOPAGO}/checkout/preferences/pref-1`, `${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}`])
    expect(ps[0]!.cuerpo).toEqual({ expires: true, expiration_date_to: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-05:00$/) })
    expect(ps[0]!.headers.get('x-idempotency-key')).toBe(`vencer-${CLAVE_SALEOR}`)
  })

  // B-2846 (N2): la preferencia se crea antes que cualquier pago suyo, así que el `date_created` del pago más antiguo
  // + `EXPIRACION_PREFERENCIA_MS` acota por arriba su vencimiento. Pasado ese instante (y la holgura de reloj) ya venció:
  // no se manda el PUT, que MP puede rechazar (4xx) sobre una preferencia vencida y bloquear la anulación para siempre.
  describe('B-2846: preferencia ya vencida', () => {
    const haceMin = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

    it('pago pendiente de hace horas (efectivo) → sin PUT de la preferencia y CANCEL_SUCCESS', async () => {
      const f = fetchDoble({
        buscar: () => busqueda(pago({ status: 'pending', date_created: haceMin(3 * 60) })),
        cancelar: () => json(pago({ status: 'cancelled' })),
        vencer: () => json({ error: 'invalid_expiration_date_to' }, 400),
      })
      const r = await llamar(ruta, ANULACION, f)
      expect(r.body).toEqual({ result: 'CANCEL_SUCCESS', amount: 120000, pspReference: PAGO_ID })
      expect(peticiones(f).some((p) => p.url.includes('/checkout/preferences/'))).toBe(false)
    })

    it('vencida aunque el psp ya no tenga forma de preferencia → no hace falta vencerla: CANCEL_SUCCESS', async () => {
      const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending', date_created: haceMin(3 * 60) })), cancelar: () => json(pago({ status: 'cancelled' })) })
      const r = await llamar(ruta, { ...ANULACION, transaction: { id: TX_ID, pspReference: PAGO_ID } }, f)
      expect(r.body).toEqual({ result: 'CANCEL_SUCCESS', amount: 120000, pspReference: PAGO_ID })
    })

    it('decide el pago MÁS ANTIGUO de la referencia (no solo los anulables)', async () => {
      const f = fetchDoble({
        buscar: () => busqueda(pago({ id: 2, status: 'pending', date_created: haceMin(5) }), pago({ id: 1, status: 'rejected', date_created: haceMin(3 * 60) })),
        cancelar: () => json(pago({ id: 2, status: 'cancelled' })),
      })
      const r = await llamar(ruta, ANULACION, f)
      expect(r.body).toEqual({ result: 'CANCEL_SUCCESS', amount: 120000, pspReference: '2' })
      expect(peticiones(f).some((p) => p.url.includes('/checkout/preferences/'))).toBe(false)
    })

    it('preferencia vigente (pago de hace 5 min) → PUT de vencimiento como antes, y luego anula', async () => {
      const f = fetchDoble({
        buscar: () => busqueda(pago({ status: 'pending', date_created: haceMin(5) })),
        cancelar: () => json(pago({ status: 'cancelled' })),
        vencer: () => json(PREF_VENCIDA),
      })
      const r = await llamar(ruta, ANULACION, f)
      expect(r.body).toMatchObject({ result: 'CANCEL_SUCCESS' })
      const ps = peticiones(f).filter((p) => p.metodo === 'PUT')
      expect(ps.map((p) => p.url)).toEqual([`${URL_API_MERCADOPAGO}/checkout/preferences/pref-1`, `${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}`])
    })

    it('preferencia vigente y MP rechaza el PUT → CANCEL_FAILURE sin anular (M1 intacto)', async () => {
      const f = fetchDoble({
        buscar: () => busqueda(pago({ status: 'pending', date_created: haceMin(5) })),
        cancelar: () => json(pago({ status: 'cancelled' })),
        vencer: () => json({}, 400),
      })
      const r = await llamar(ruta, ANULACION, f)
      expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_FALLIDA })
      expect(putsPago(f)).toHaveLength(0)
    })

    it('justo dentro de vigencia + holgura (pago de hace 33 min) → aún se manda el PUT', async () => {
      const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending', date_created: haceMin(33) })), cancelar: () => json(pago({ status: 'cancelled' })), vencer: () => json(PREF_VENCIDA) })
      await llamar(ruta, ANULACION, f)
      expect(peticiones(f).some((p) => p.url.includes('/checkout/preferences/'))).toBe(true)
    })

    it('LOW: el cuerpo del PUT es determinista para la misma clave: expiration_date_to = date_created del pago más antiguo', async () => {
      const creado = '2026-12-03T09:10:11.000-05:00'
      const reciente = new Date(Date.parse(creado)).getTime()
      const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending', date_created: creado })), cancelar: () => json(pago({ status: 'cancelled' })), vencer: () => json(PREF_VENCIDA) })
      const ahora = () => new Date(reciente + 60_000)
      await llamarCon(ruta, ANULACION, f, ahora)
      await llamarCon(ruta, ANULACION, f, () => new Date(reciente + 120_000))
      const cuerpos = peticiones(f).filter((p) => p.url.includes('/checkout/preferences/')).map((p) => p.cuerpo)
      expect(cuerpos).toEqual([
        { expires: true, expiration_date_to: '2026-12-03T09:10:11.000-05:00' },
        { expires: true, expiration_date_to: '2026-12-03T09:10:11.000-05:00' },
      ])
    })

    it('un date_created en el futuro (reloj de MP adelantado) no aplaza el vencimiento: se usa ahora', async () => {
      const ahora = new Date('2026-12-03T14:00:00.000Z')
      const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending', date_created: '2026-12-03T14:03:00.000Z' })), cancelar: () => json(pago({ status: 'cancelled' })), vencer: () => json(PREF_VENCIDA) })
      await llamarCon(ruta, ANULACION, f, () => ahora)
      const put = peticiones(f).find((p) => p.url.includes('/checkout/preferences/'))!
      expect(put.cuerpo).toEqual({ expires: true, expiration_date_to: '2026-12-03T09:00:00.000-05:00' })
    })
  })

  it.each([
    ['psp vacío', ''],
    ['psp que es un id de pago, no una preferencia', PAGO_ID],
  ])('M1: %s → no se puede vencer la preferencia: CANCEL_FAILURE sin anular nada', async (_caso, psp) => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending' })), cancelar: () => json(pago({ status: 'cancelled' })), vencer: () => json(PREF_VENCIDA) })
    const r = await llamar(ruta, { ...ANULACION, transaction: { id: TX_ID, pspReference: psp } }, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_FALLIDA })
    expect(peticiones(f).some((p) => p.metodo === 'PUT')).toBe(false)
  })

  it.each([['ausente', undefined], ['inválida', 'no válida!']])('H1: idempotencyKey %s → CANCEL_FAILURE sin red', async (_caso, idempotencyKey) => {
    const f = fetchDoble({})
    const r = await llamar(ruta, { ...ANULACION, idempotencyKey }, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_SIN_CLAVE_IDEMPOTENCIA })
    expect(f).not.toHaveBeenCalled()
  })

  it('pago aprobado → CANCEL_FAILURE «use un reembolso», sin PUT', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'approved' }), pago({ id: 2, status: 'pending' })) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_COBRADO })
    expect(putsPago(f).length > 0).toBe(false)
  })

  it.each([[[]], [['authorized']], [['rejected', 'cancelled']]])('sin pagos pending/in_process (%j) → CANCEL_FAILURE, sin PUT', async (estados) => {
    const f = fetchDoble({ buscar: () => busqueda(...estados.map((status, i) => pago({ id: i + 1, status }))) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_SIN_PENDIENTE })
    expect(putsPago(f).length > 0).toBe(false)
  })

  it('MP no deja el pago en cancelled → CANCEL_FAILURE', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'pending' })), cancelar: () => json(pago({ status: 'pending' })), vencer: () => json(PREF_VENCIDA) })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_FALLIDA })
  })

  it.each([
    ['búsqueda caída', { buscar: () => json({}, 503) }],
    ['PUT rechazado (400/2018)', { buscar: () => busqueda(pago({ status: 'pending' })), vencer: () => json(PREF_VENCIDA), cancelar: () => json({ status: 400 }, 400) }],
    ['PUT sin respuesta', { buscar: () => busqueda(pago({ status: 'pending' })), vencer: () => json(PREF_VENCIDA), cancelar: () => Promise.reject(new TypeError('fetch failed')) }],
    ['M1: vencer la preferencia falla (400)', { buscar: () => busqueda(pago({ status: 'pending' })), vencer: () => json({ error: 'invalid_expiration_date_to' }, 400), cancelar: () => json(pago({ status: 'cancelled' })) }],
    ['M1: vencer la preferencia sin respuesta', { buscar: () => busqueda(pago({ status: 'pending' })), vencer: () => Promise.reject(new TypeError('fetch failed')), cancelar: () => json(pago({ status: 'cancelled' })) }],
  ] as Array<[string, Red]>)('%s → CANCEL_FAILURE fijo', async (_caso, red) => {
    const r = await llamar(ruta, ANULACION, fetchDoble(red))
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_FALLIDA })
  })

  it('dos pagos pendientes: cancela ambos; si uno falla → CANCEL_FAILURE + revisión humana', async () => {
    const f = fetchDoble({
      buscar: () => busqueda(pago({ id: 1, status: 'pending' }), pago({ id: 2, status: 'in_process' })),
      cancelar: (u) => (u.endsWith('/1') ? json(pago({ id: 1, status: 'cancelled' })) : json({}, 400)),
      vencer: () => json(PREF_VENCIDA),
    })
    const r = await llamar(ruta, ANULACION, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_FALLIDA })
    expect(putsPago(f)).toHaveLength(2)
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('ID de transacción sin la forma esperada → CANCEL_FAILURE sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, { ...ANULACION, transaction: { id: 'no-es-un-id', pspReference: '' } }, f)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_ANULACION_FALLIDA })
    expect(f).not.toHaveBeenCalled()
  })

  it('apagada → respuesta fija «no disponible» sin red', async () => {
    const f = fetchDoble({})
    const r = await llamar(ruta, ANULACION, f, APAGADA)
    expect(r.body).toEqual({ result: 'CANCEL_FAILURE', amount: 120000, pspReference: A_FALLIDA, message: MENSAJE_NO_DISPONIBLE })
    expect(f).not.toHaveBeenCalled()
  })
})

describe('B-2877: pspReference único en los REFUND/CANCEL_FAILURE sin nada creado en Mercado Pago', () => {
  // Saleor deduplica por (transacción, pspReference, type): dos fallos con psp nulo e importes distintos chocaban
  // («already exists with different amount») y el operador veía ese error en vez del motivo.
  it('dos REFUND_FAILURE seguidos (importes distintos) → referencias distintas con el psp de la transacción', async () => {
    const f = fetchDoble({ pago: () => json(pago({ status: 'pending' })) })
    const a = (await llamar(RUTAS_WEBHOOKS.transactionRefund, REEMBOLSO(10000), f)).body as Record<string, unknown>
    const b = (await llamar(RUTAS_WEBHOOKS.transactionRefund, REEMBOLSO(19000), f)).body as Record<string, unknown>
    expect(a).toMatchObject({ result: 'REFUND_FAILURE', amount: 10000 })
    expect(b).toMatchObject({ result: 'REFUND_FAILURE', amount: 19000 })
    expect(a.pspReference).toMatch(new RegExp(`^${PAGO_ID}:reembolso-fallido:[0-9a-f-]{36}$`))
    expect(b.pspReference).toMatch(new RegExp(`^${PAGO_ID}:reembolso-fallido:[0-9a-f-]{36}$`))
    expect(a.pspReference).not.toBe(b.pspReference)
    // No es una referencia sin id: la conciliación nunca la casa con un reembolso de Mercado Pago.
    expect(pagoDeReferenciaSinId(a.pspReference)).toBeUndefined()
  })

  it('el REFUND_FAILURE con el id del reembolso rechazado conserva ese psp (sí es de Mercado Pago)', async () => {
    const f = fetchDoble({ pago: () => json(pago()), reembolsar: () => json({ id: 782, status: 'rejected' }, 201) })
    const r = await llamar(RUTAS_WEBHOOKS.transactionRefund, REEMBOLSO(), f)
    expect((r.body as Record<string, unknown>).pspReference).toBe('782')
  })

  it('dos CANCEL_FAILURE seguidos (importes distintos) → referencias distintas', async () => {
    const f = fetchDoble({ buscar: () => busqueda(pago({ status: 'approved' })) })
    const cuerpo = (amount: number) => ({ ...ANULACION, action: { amount, currency: 'COP' } })
    const a = (await llamar(RUTAS_WEBHOOKS.transactionCancel, cuerpo(10000), f)).body as Record<string, unknown>
    const b = (await llamar(RUTAS_WEBHOOKS.transactionCancel, cuerpo(19000), f)).body as Record<string, unknown>
    expect(a).toMatchObject({ result: 'CANCEL_FAILURE', amount: 10000, message: MENSAJE_ANULACION_COBRADO })
    expect(b).toMatchObject({ result: 'CANCEL_FAILURE', amount: 19000 })
    expect(a.pspReference).toMatch(/^pref-1:anulacion-fallida:[0-9a-f-]{36}$/)
    expect(a.pspReference).not.toBe(b.pspReference)
  })

  it('apagada: dos fallos seguidos también llevan referencias distintas', async () => {
    const f = fetchDoble({})
    const a = (await llamar(RUTAS_WEBHOOKS.transactionCancel, ANULACION, f, APAGADA)).body as Record<string, unknown>
    const b = (await llamar(RUTAS_WEBHOOKS.transactionCancel, ANULACION, f, APAGADA)).body as Record<string, unknown>
    expect(a.pspReference).toEqual(A_FALLIDA)
    expect(a.pspReference).not.toBe(b.pspReference)
    expect(f).not.toHaveBeenCalled()
  })
})
