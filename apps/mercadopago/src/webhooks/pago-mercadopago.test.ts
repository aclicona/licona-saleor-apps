// B-430 parte 3 (B-2820): TRANSACTION_INITIALIZE_SESSION, TRANSACTION_PROCESS_SESSION y TRANSACTION_CHARGE_REQUESTED
// con el interruptor encendido. Red solo a través de un `fetch` doble inyectado en el cliente: nunca la de verdad.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigPagos } from '../config.js'
import { MENSAJE_PAGO_EN_CURSO, MENSAJE_TRANSACCION_AJENA } from '../lib/guardia-segundo-cobro.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import {
  MENSAJE_IMPORTE_INVALIDO,
  MENSAJE_MONEDA,
  MENSAJE_NO_DISPONIBLE,
  MENSAJE_PAGO_DESCONOCIDO,
  MENSAJE_PAGO_PENDIENTE,
  MENSAJE_PAGO_RECHAZADO,
  MENSAJE_RECHAZO_INICIO,
  MENSAJE_SIN_CAPTURA,
  MENSAJE_SIN_INICIO,
  MENSAJE_SIN_PAGO,
  MENSAJE_SIN_SALDO,
} from '../lib/respuestas.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import { URL_API_MERCADOPAGO, type FetchFn } from '../mercadopago/cliente.js'
import { EXPIRACION_PREFERENCIA_MS, RUTA_NOTIFICACIONES } from './transaction-initialize.js'
import { manejadoresSincronos } from './sincronos.js'

const verificar = vi.mocked(verifySaleorWebhook)

const TOKEN = 'TEST-token-ficticio-0000'
const APP_URL = 'https://mp.example.test'
const TIENDA = 'https://tienda.example.test'
const URLS = { appUrl: APP_URL, storefrontUrl: TIENDA }
const ENCENDIDA: ConfigPagos = { activa: true, mercadopago: { accessToken: TOKEN, webhookSecret: 's', publicKey: 'p', ...URLS } }
const APAGADA: ConfigPagos = { activa: false }
const AHORA = new Date('2026-12-03T12:00:00.000Z')

const UUID = '5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f'
const TX_ID = Buffer.from(`TransactionItem:${UUID}`).toString('base64')
const REF = referenciaParaMercadoPago(TX_ID)
const CHECKOUT = Buffer.from('Checkout:abc').toString('base64')
const APP_ID = 'QXBwOjE='
const PREF = { id: '202809963-920c288b-4ebb-40be-966f-700250fa5370', init_point: 'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=x' }

const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })
const pago = (id: number, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  status,
  external_reference: REF,
  transaction_amount: 120000,
  currency_id: 'COP',
  ...extra,
})

type Ruta = 'crear' | 'buscar' | 'preferencia'
type Respuestas = Partial<Record<Ruta, () => Promise<Response>>>

/** `fetch` doble que responde según la petición. Lo no preparado falla como un error de red. */
function fetchDoble(respuestas: Respuestas) {
  return vi.fn<Parameters<FetchFn>, Promise<Response>>((url, init) => {
    const u = String(url)
    const ruta: Ruta | undefined =
      init.method === 'POST' && u === `${URL_API_MERCADOPAGO}/checkout/preferences`
        ? 'crear'
        : u.startsWith(`${URL_API_MERCADOPAGO}/v1/payments/search?`)
          ? 'buscar'
          : u.startsWith(`${URL_API_MERCADOPAGO}/checkout/preferences/`)
            ? 'preferencia'
            : undefined
    const r = ruta && respuestas[ruta]
    return r ? r() : Promise.reject(new TypeError('fetch failed'))
  })
}

const peticiones = (f: ReturnType<typeof fetchDoble>) =>
  f.mock.calls.map(([url, init]) => ({
    url: String(url),
    metodo: init.method,
    headers: new Headers(init.headers),
    cuerpo: init.body ? JSON.parse(String(init.body)) : undefined,
    signal: init.signal,
  }))

function llamar(ruta: string, cuerpo: unknown, f: ReturnType<typeof fetchDoble>, config: ConfigPagos = ENCENDIDA) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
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
  const promesa = manejadoresSincronos(config, { fetchFn: f, ahora: () => AHORA })[ruta]!(req, reply as unknown as FastifyReply)
  return { promesa: promesa.then(() => estado), log }
}

const INICIO = {
  transaction: { id: TX_ID, pspReference: '' },
  sourceObject: { __typename: 'Checkout', id: CHECKOUT, email: 'comprador@example.com', transactions: [] },
  recipient: { id: APP_ID },
  action: { amount: 120000, currency: 'COP' },
  data: null,
}
const PROCESO = { transaction: { id: TX_ID, pspReference: PREF.id }, action: { amount: 120000, currency: 'COP' }, data: null }

beforeEach(() => {
  vi.clearAllMocks()
  verificar.mockResolvedValue(undefined)
  vi.stubEnv('SALEOR_API_URL', 'https://saleor.example.test/graphql/')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('TRANSACTION_INITIALIZE_SESSION encendido: preferencia de Checkout Pro', () => {
  const inicio = (cuerpo: unknown, f: ReturnType<typeof fetchDoble>) => llamar(RUTAS_WEBHOOKS.transactionInitialize, cuerpo, f)

  it('crea la preferencia y responde CHARGE_ACTION_REQUIRED con data.url = init_point', async () => {
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const { promesa } = inicio(INICIO, f)
    expect(await promesa).toEqual({
      status: 200,
      body: { result: 'CHARGE_ACTION_REQUIRED', amount: 120000, pspReference: PREF.id, actions: [], data: { url: PREF.init_point } },
    })
    const [p] = peticiones(f)
    expect(p!.headers.get('x-idempotency-key')).toBe(`preferencia-${REF}`)
    expect(p!.signal).toBeInstanceOf(AbortSignal)
    const retorno = `${TIENDA}/checkout/orden/${TX_ID}`
    expect(p!.cuerpo).toMatchObject({
      items: [{ quantity: 1, unit_price: 120000, currency_id: 'COP' }],
      external_reference: REF,
      notification_url: `${APP_URL}${RUTA_NOTIFICACIONES}`,
      back_urls: { success: retorno, failure: retorno, pending: retorno },
      auto_return: 'approved',
      expires: true,
    })
    // ~30 min de vigencia desde ahora, en hora de Colombia.
    expect(EXPIRACION_PREFERENCIA_MS).toBe(30 * 60_000)
    expect(p!.cuerpo.expiration_date_to).toBe('2026-12-03T07:30:00.000-05:00')
  })

  it('ruido decimal de Saleor: cobra pesos enteros y responde el importe del evento', async () => {
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const { promesa } = inicio({ ...INICIO, action: { amount: 120000.004, currency: 'COP' } }, f)
    expect((await promesa).body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', amount: 120000.004 })
    expect(peticiones(f)[0]!.cuerpo.items[0].unit_price).toBe(120000)
  })

  it.each([
    ['moneda distinta de COP', { amount: 120000, currency: 'USD' }, MENSAJE_MONEDA],
    ['sin saldo por cobrar', { amount: 0, currency: 'COP' }, MENSAJE_SIN_SALDO],
    ['decimales reales', { amount: 120000.5, currency: 'COP' }, MENSAJE_IMPORTE_INVALIDO],
    ['importe que no es número', { amount: '120000', currency: 'COP' }, MENSAJE_IMPORTE_INVALIDO],
  ])('%s → CHARGE_FAILURE sin tocar Mercado Pago', async (_t, action, mensaje) => {
    const f = fetchDoble({})
    const { promesa } = inicio({ ...INICIO, action }, f)
    const amount = typeof action.amount === 'number' ? { amount: action.amount } : {}
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', ...amount, message: mensaje })
    expect(f).not.toHaveBeenCalled()
  })

  it('id de transacción que no se puede codificar → CHARGE_FAILURE sin tocar Mercado Pago', async () => {
    const f = fetchDoble({})
    const { promesa } = inicio({ ...INICIO, transaction: { id: 'no-es-un-id', pspReference: '' } }, f)
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_SIN_INICIO })
    expect(f).not.toHaveBeenCalled()
  })

  it('defensa en profundidad: una appUrl sin https (config.ts ya la rechaza) → CHARGE_FAILURE sin crear la preferencia', async () => {
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const config: ConfigPagos = { activa: true, mercadopago: { accessToken: TOKEN, webhookSecret: 's', publicKey: 'p', appUrl: 'http://localhost:3004', storefrontUrl: TIENDA } }
    const { promesa, log } = llamar(RUTAS_WEBHOOKS.transactionInitialize, INICIO, f, config)
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_SIN_INICIO })
    expect(f).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalled()
  })

  it('guardia: otra transacción viva del checkout con pago pendiente → CHARGE_FAILURE y sin preferencia', async () => {
    const otraId = Buffer.from('TransactionItem:00000000-0000-4000-8000-000000000002').toString('base64')
    const otra = {
      id: otraId,
      pspReference: 'pref-otra',
      createdAt: new Date(AHORA.getTime() - 5 * 60_000).toISOString(),
      createdBy: { __typename: 'App', id: APP_ID },
      events: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-otra', createdBy: { __typename: 'App', id: APP_ID } }],
    }
    const f = fetchDoble({
      buscar: () => Promise.resolve(json({ results: [{ ...pago(1, 'pending'), external_reference: referenciaParaMercadoPago(otraId) }], paging: { total: 1 } })),
      crear: () => Promise.resolve(json(PREF, 201)),
    })
    const { promesa } = inicio({ ...INICIO, sourceObject: { ...INICIO.sourceObject, transactions: [otra] } }, f)
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_PAGO_EN_CURSO })
    expect(peticiones(f).map((p) => p.metodo)).toEqual(['GET'])
  })

  it('guardia: cobro vivo de otra App del checkout → CHARGE_FAILURE sin pspReference y sin llamar a Mercado Pago (B-3060)', async () => {
    const otraApp = { __typename: 'App', id: 'QXBwOjI=' }
    const otra = {
      id: Buffer.from('TransactionItem:00000000-0000-4000-8000-000000000002').toString('base64'),
      pspReference: 'wompi-1',
      createdAt: new Date(AHORA.getTime() - 2 * 60_000).toISOString(),
      createdBy: otraApp,
      events: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'wompi-1', createdBy: otraApp }],
    }
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const { promesa } = inicio({ ...INICIO, sourceObject: { ...INICIO.sourceObject, transactions: [otra] } }, f)
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_PAGO_EN_CURSO })
    expect(f).not.toHaveBeenCalled()
  })

  it('guardia: la transacción actual es de otra App → CHARGE_FAILURE sin pspReference y sin llamar a Mercado Pago (B-3068)', async () => {
    const actual = {
      id: TX_ID,
      pspReference: 'wompi-1',
      createdAt: new Date(AHORA.getTime() - 60_000).toISOString(),
      createdBy: { __typename: 'App', id: 'QXBwOjI=' },
      events: [],
    }
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const { promesa } = inicio({ ...INICIO, sourceObject: { ...INICIO.sourceObject, transactions: [actual] } }, f)
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_TRANSACCION_AJENA })
    expect(f).not.toHaveBeenCalled()
  })

  it.each(['http://www.mercadopago.com.co/checkout/v1/redirect?pref_id=x', 'https://mercadopago.com.co.atacante.example/pagar', 'https://evil.example/mercadopago.com'])(
    'init_point fuera de Mercado Pago (%s) → respuesta inválida: CHARGE_FAILURE sin data (L-1)',
    async (initPoint) => {
      const f = fetchDoble({ crear: () => Promise.resolve(json({ ...PREF, init_point: initPoint }, 201)) })
      const { body } = await inicio(INICIO, f).promesa
      expect(body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_SIN_INICIO })
    },
  )

  it('400 al crear (rechazo cierto) → CHARGE_FAILURE con mensaje fijo', async () => {
    const f = fetchDoble({ crear: () => Promise.resolve(json({ message: 'invalid unit_price detalle-interno' }, 400)) })
    const { promesa } = inicio(INICIO, f)
    const { body } = await promesa
    expect(body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_RECHAZO_INICIO })
    expect(JSON.stringify(body)).not.toContain('detalle-interno')
  })

  it.each([
    ['503', () => Promise.resolve(json({}, 503))],
    ['error de red', () => Promise.reject(new TypeError('fetch failed'))],
    ['2xx sin init_point', () => Promise.resolve(json({ id: 'x' }, 201))],
  ])('%s al crear → CHARGE_FAILURE: nadie recibió el init_point, nadie puede pagar esa preferencia', async (_t, crear) => {
    const f = fetchDoble({ crear })
    const { promesa, log } = inicio(INICIO, f)
    expect((await promesa).body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_SIN_INICIO })
    expect(log.error).toHaveBeenCalled()
  })

  it('nunca escribe el token, el init_point ni el correo en el log', async () => {
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const { promesa, log } = inicio(INICIO, f)
    await promesa
    const todo = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls, log.child.mock.calls])
    expect(todo).not.toContain(TOKEN)
    expect(todo).not.toContain('comprador@example.com')
    expect(todo).not.toContain(PREF.init_point)
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ pspReference: PREF.id }), expect.any(String))
  })
})

describe('TRANSACTION_PROCESS_SESSION encendido: busca los pagos por external_reference', () => {
  const proceso = (f: ReturnType<typeof fetchDoble>, cuerpo: unknown = PROCESO) => llamar(RUTAS_WEBHOOKS.transactionProcess, cuerpo, f)
  const busqueda = (...results: unknown[]) => () => Promise.resolve(json({ results, paging: { total: results.length } }))
  const preferencia = () => Promise.resolve(json({ ...PREF, external_reference: REF }))

  it('pago aprobado con el importe → CHARGE_SUCCESS con pspReference = id del pago y acción REFUND', async () => {
    const f = fetchDoble({ buscar: busqueda(pago(555, 'approved')) })
    const { body } = await proceso(f).promesa
    expect(body).toEqual({ result: 'CHARGE_SUCCESS', amount: 120000, pspReference: '555', actions: ['REFUND'] })
    const [p] = peticiones(f)
    expect(p!.url).toContain(`external_reference=${REF}`)
    expect(p!.signal).toBeInstanceOf(AbortSignal)
  })

  it('un rechazo seguido de un aprobado → CHARGE_SUCCESS (el comprador reintentó)', async () => {
    const f = fetchDoble({ buscar: busqueda(pago(556, 'approved'), pago(555, 'rejected')) })
    expect((await proceso(f).promesa).body).toMatchObject({ result: 'CHARGE_SUCCESS', pspReference: '556' })
  })

  it('dos pagos aprobados → reporta el más reciente y grita doble cobro para revisión humana', async () => {
    const f = fetchDoble({ buscar: busqueda(pago(557, 'approved'), pago(556, 'approved')) })
    const { promesa, log } = proceso(f)
    expect((await promesa).body).toMatchObject({ result: 'CHARGE_SUCCESS', pspReference: '557' })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.stringMatching(/más de un pago aprobado/))
  })

  it.each([
    ['otro importe', { transaction_amount: 1000 }],
    ['otra moneda', { currency_id: 'USD' }],
  ])('aprobado con %s → NO es éxito: CHARGE_ACTION_REQUIRED y revisión humana', async (_t, extra) => {
    const f = fetchDoble({ buscar: busqueda(pago(555, 'approved', extra)), preferencia })
    const { promesa, log } = proceso(f)
    expect((await promesa).body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', pspReference: PREF.id })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('rechazado dentro de la preferencia NO es fallo: CHARGE_ACTION_REQUIRED con la misma url para reintentar', async () => {
    const f = fetchDoble({ buscar: busqueda(pago(555, 'rejected')), preferencia })
    expect((await proceso(f).promesa).body).toEqual({
      result: 'CHARGE_ACTION_REQUIRED',
      amount: 120000,
      pspReference: PREF.id,
      actions: [],
      message: MENSAJE_PAGO_RECHAZADO,
      data: { url: PREF.init_point },
    })
    expect(peticiones(f)[1]!.url).toBe(`${URL_API_MERCADOPAGO}/checkout/preferences/${PREF.id}`)
  })

  it.each(['pending', 'in_process', 'authorized'])('%s → CHARGE_ACTION_REQUIRED «pendiente»', async (estado) => {
    const f = fetchDoble({ buscar: busqueda(pago(555, estado)), preferencia })
    expect((await proceso(f).promesa).body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', pspReference: PREF.id, message: MENSAJE_PAGO_PENDIENTE })
  })

  it.each([[[]], [[pago(555, 'cancelled')]]])('sin pagos vivos (%j) → CHARGE_ACTION_REQUIRED, nunca CHARGE_FAILURE', async (pagos) => {
    const f = fetchDoble({ buscar: busqueda(...pagos), preferencia })
    expect((await proceso(f).promesa).body).toMatchObject({
      result: 'CHARGE_ACTION_REQUIRED',
      pspReference: PREF.id,
      message: MENSAJE_SIN_PAGO,
      data: { url: PREF.init_point },
    })
  })

  it.each(['in_mediation', 'charged_back', 'refunded'])('%s sin aprobado → CHARGE_ACTION_REQUIRED y revisión humana', async (estado) => {
    const f = fetchDoble({ buscar: busqueda(pago(555, estado)), preferencia })
    const { promesa, log } = proceso(f)
    expect((await promesa).body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED' })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true, estado }), expect.any(String))
  })

  it('init_point de la preferencia fuera de Mercado Pago → se responde sin url (L-1)', async () => {
    const f = fetchDoble({ buscar: busqueda(pago(555, 'rejected')), preferencia: () => Promise.resolve(json({ ...PREF, init_point: 'https://evil.example/x' })) })
    const { body } = await proceso(f).promesa
    expect(body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', message: MENSAJE_PAGO_RECHAZADO })
    expect(body).not.toHaveProperty('data')
  })

  it.each([
    ['action.currency USD', { amount: 120000, currency: 'USD' }],
    ['sin action.currency', { amount: 120000 }],
  ])('aprobado en COP pero %s → no es éxito (L-2)', async (_t, action) => {
    const f = fetchDoble({ buscar: busqueda(pago(555, 'approved')), preferencia })
    const { body } = await proceso(f, { ...PROCESO, action }).promesa
    expect(body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED' })
  })

  it('si no se puede leer la preferencia, responde sin url (no falla)', async () => {
    const f = fetchDoble({ buscar: busqueda(pago(555, 'rejected')), preferencia: () => Promise.resolve(json({}, 503)) })
    const { body } = await proceso(f).promesa
    expect(body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', message: MENSAJE_PAGO_RECHAZADO })
    expect(body).not.toHaveProperty('data')
  })

  it('búsqueda de más de una página → CHARGE_ACTION_REQUIRED desconocido, lo loguea para revisión humana', async () => {
    const f = fetchDoble({ buscar: () => Promise.resolve(json({ results: [pago(1, 'rejected')], paging: { total: 31 } })) })
    const { promesa, log } = proceso(f)
    expect((await promesa).body).toEqual({
      result: 'CHARGE_ACTION_REQUIRED',
      amount: 120000,
      pspReference: PREF.id,
      actions: [],
      message: MENSAJE_PAGO_DESCONOCIDO,
    })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.stringMatching(/más de una página/))
  })

  it.each([
    ['503', () => Promise.resolve(json({}, 503))],
    ['error de red', () => Promise.reject(new TypeError('fetch failed'))],
  ])('búsqueda con %s → CHARGE_ACTION_REQUIRED desconocido (nunca CHARGE_FAILURE)', async (_t, buscar) => {
    const f = fetchDoble({ buscar })
    expect((await proceso(f).promesa).body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', message: MENSAJE_PAGO_DESCONOCIDO })
  })

  it('sin pspReference (inicio fallido o antiguo) busca igual por la referencia y no inventa psp', async () => {
    const f = fetchDoble({ buscar: busqueda() })
    const { body } = await proceso(f, { ...PROCESO, transaction: { id: TX_ID, pspReference: '' } }).promesa
    expect(body).toEqual({ result: 'CHARGE_ACTION_REQUIRED', amount: 120000, actions: [], message: MENSAJE_SIN_PAGO })
    expect(peticiones(f)).toHaveLength(1)
  })

  it('id de transacción que no se puede codificar → desconocido sin tocar Mercado Pago', async () => {
    const f = fetchDoble({})
    const { body } = await proceso(f, { ...PROCESO, transaction: { id: 'raro', pspReference: PREF.id } }).promesa
    expect(body).toMatchObject({ result: 'CHARGE_ACTION_REQUIRED', message: MENSAJE_PAGO_DESCONOCIDO })
    expect(f).not.toHaveBeenCalled()
  })
})

describe('TRANSACTION_CHARGE_REQUESTED: no hay autorización separada', () => {
  it('encendido → CHARGE_FAILURE fijo, sin red', async () => {
    const f = fetchDoble({})
    const { body } = await llamar(RUTAS_WEBHOOKS.transactionCharge, PROCESO, f).promesa
    expect(body).toEqual({ result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_SIN_CAPTURA })
    expect(f).not.toHaveBeenCalled()
  })
})

describe('con el interruptor apagado todo responde como antes y sin red', () => {
  it.each(Object.values(RUTAS_WEBHOOKS))('%s', async (ruta) => {
    const f = fetchDoble({ crear: () => Promise.resolve(json(PREF, 201)) })
    const { body } = await llamar(ruta, { ...INICIO, transaction: PROCESO.transaction }, f, APAGADA).promesa
    expect(f).not.toHaveBeenCalled()
    expect(JSON.stringify(body)).toMatch(new RegExp(`${MENSAJE_NO_DISPONIBLE}|"disponible":false`))
  })
})
