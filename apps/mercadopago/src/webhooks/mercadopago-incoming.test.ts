// B-430 parte 4 (B-2821): notificaciones de Mercado Pago → transactionEventReport. Toda la red pasa por dobles
// inyectados (`fetchFn` de Mercado Pago y `fetchSaleor`): nunca la de verdad.
import { createHmac } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigPagos } from '../config.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import { CODIGO_IMPORTE_INCONSISTENTE } from '../lib/saleor-client.js'
import { URL_API_MERCADOPAGO, type FetchFn } from '../mercadopago/cliente.js'
import { manejadorNotificaciones } from './sincronos.js'

const SECRETO = 'secreto-notificaciones-ficticio'
const ENCENDIDA: ConfigPagos = {
  activa: true,
  mercadopago: { accessToken: 'TEST-token-ficticio', webhookSecret: SECRETO, publicKey: 'p', appUrl: 'https://mp.example.test', storefrontUrl: 'https://t.example.test' },
}
const SALEOR_URL = 'https://saleor.example.test/graphql/'
const UUID = '5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f'
const TX_ID = Buffer.from(`TransactionItem:${UUID}`).toString('base64')
const REF = referenciaParaMercadoPago(TX_ID)
const PAGO_ID = '1234567890'
const REQUEST_ID = 'req-0001'
const TS = '1764763200000'

const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })
const pago = (extra: Record<string, unknown> = {}) => ({
  id: Number(PAGO_ID),
  status: 'approved',
  external_reference: REF,
  transaction_amount: 120000,
  currency_id: 'COP',
  payer: { email: 'comprador@example.com' },
  ...extra,
})
const eventos = (amount: number | string = 120000, currency = 'COP') => ({
  data: {
    transaction: {
      id: TX_ID,
      events: [
        { type: 'CHARGE_REQUEST', pspReference: 'pref-1', amount: { amount, currency } },
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-1', amount: { amount, currency } },
      ],
    },
  },
})
const reporte = (extra: Record<string, unknown> = {}) => ({
  data: { transactionEventReport: { alreadyProcessed: false, transaction: { id: TX_ID }, errors: [], ...extra } },
})

function firmar(dataId: string, requestId = REQUEST_ID, secreto = SECRETO): string {
  const v1 = createHmac('sha256', secreto).update(`id:${dataId.toLowerCase()};request-id:${requestId};ts:${TS};`).digest('hex')
  return `ts=${TS},v1=${v1}`
}

interface Escenario {
  config?: ConfigPagos
  query?: Record<string, unknown>
  headers?: Record<string, string>
  mp?: () => Promise<Response>
  saleorEventos?: () => Promise<Response>
  saleorReporte?: () => Promise<Response>
}

/** Llama al handler real con dobles de `fetch`; lo no preparado falla como un error de red. */
async function notificar(e: Escenario = {}) {
  const fetchMp = vi.fn<Parameters<FetchFn>, Promise<Response>>((url) =>
    String(url) === `${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}` && e.mp ? e.mp() : Promise.reject(new TypeError('fetch failed')),
  )
  const fetchSaleor = vi.fn<Parameters<FetchFn>, Promise<Response>>((url, init) => {
    const { query } = JSON.parse(String(init.body)) as { query: string }
    const r = query.startsWith('mutation') ? e.saleorReporte : e.saleorEventos
    return String(url) === SALEOR_URL && r ? r() : Promise.reject(new TypeError('fetch failed'))
  })
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const cuerpo = { action: 'payment.updated', type: 'payment', data: { id: PAGO_ID } }
  const req = {
    query: e.query ?? { 'data.id': PAGO_ID, type: 'payment' },
    headers: e.headers ?? { 'x-signature': firmar(PAGO_ID), 'x-request-id': REQUEST_ID },
    body: cuerpo,
    rawBody: JSON.stringify(cuerpo),
    log,
  } as unknown as FastifyRequest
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
  await manejadorNotificaciones(e.config ?? ENCENDIDA, { fetchFn: fetchMp, fetchSaleor })(req, reply as unknown as FastifyReply)
  const mutaciones = fetchSaleor.mock.calls
    .map(([, init]) => JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> })
    .filter((b) => b.query.startsWith('mutation'))
  return { ...estado, fetchMp, fetchSaleor, mutaciones, log }
}

const aprobadoCompleto: Escenario = {
  mp: () => Promise.resolve(json(pago())),
  saleorEventos: () => Promise.resolve(json(eventos())),
  saleorReporte: () => Promise.resolve(json(reporte())),
}

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('SALEOR_API_URL', SALEOR_URL)
  vi.stubEnv('SALEOR_APP_TOKEN', 'tok-ficticio')
})

describe('interruptor y registro', () => {
  it('apagada → 503 sin red (Mercado Pago reintentará)', async () => {
    const r = await notificar({ ...aprobadoCompleto, config: { activa: false } })
    expect(r.status).toBe(503)
    expect(r.fetchMp).not.toHaveBeenCalled()
    expect(r.fetchSaleor).not.toHaveBeenCalled()
  })

  it.each(['SALEOR_APP_TOKEN', 'SALEOR_API_URL'])('sin %s → 503 sin consultar a Mercado Pago', async (variable) => {
    vi.stubEnv(variable, '')
    const r = await notificar(aprobadoCompleto)
    expect(r.status).toBe(503)
    expect(r.fetchMp).not.toHaveBeenCalled()
  })
})

describe('tipo y firma', () => {
  it.each([{ 'data.id': '99', type: 'merchant_order' }, { id: '99', topic: 'merchant_order' }, {}])(
    'notificación que no es de pago (%o) → 200 sin efecto ni red',
    async (query) => {
      const r = await notificar({ ...aprobadoCompleto, query })
      expect(r.status).toBe(200)
      expect(r.fetchMp).not.toHaveBeenCalled()
      expect(r.fetchSaleor).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['firma con otro secreto', { 'x-signature': firmar(PAGO_ID, REQUEST_ID, 'otro'), 'x-request-id': REQUEST_ID }],
    ['firma de otro pago', { 'x-signature': firmar('999'), 'x-request-id': REQUEST_ID }],
    ['sin x-signature', { 'x-request-id': REQUEST_ID }],
    ['sin x-request-id', { 'x-signature': firmar(PAGO_ID) }],
  ])('%s → 401 sin consultar a Mercado Pago', async (_caso, headers) => {
    const r = await notificar({ ...aprobadoCompleto, headers })
    expect(r.status).toBe(401)
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
    expect(r.fetchMp).not.toHaveBeenCalled()
    expect(r.mutaciones).toEqual([])
  })

  it('consulta el pago con el data.id firmado de la query, nunca el del cuerpo', async () => {
    const r = await notificar(aprobadoCompleto)
    expect(r.fetchMp).toHaveBeenCalledTimes(1)
    expect(String(r.fetchMp.mock.calls[0]![0])).toBe(`${URL_API_MERCADOPAGO}/v1/payments/${PAGO_ID}`)
  })
})

describe('pago aprobado', () => {
  it('reporta CHARGE_SUCCESS con pspReference = id del pago y el importe que Saleor pidió → 200', async () => {
    const r = await notificar(aprobadoCompleto)
    expect(r.status).toBe(200)
    expect(r.mutaciones).toHaveLength(1)
    expect(r.mutaciones[0]!.variables).toEqual({
      transactionId: TX_ID,
      type: 'CHARGE_SUCCESS',
      amount: '120000',
      pspReference: PAGO_ID,
      message: 'Mercado Pago: approved',
      availableActions: ['REFUND'],
    })
    const auth = new Headers(r.fetchSaleor.mock.calls[0]![1].headers).get('authorization')
    expect(auth).toBe('Bearer tok-ficticio')
  })

  it('con ruido decimal de Saleor reporta el importe de Saleor (el mismo de transaction-process), no el de MP', async () => {
    const r = await notificar({ ...aprobadoCompleto, saleorEventos: () => Promise.resolve(json(eventos(120000.004))) })
    expect(r.mutaciones[0]!.variables.amount).toBe('120000.004')
  })

  it('evento ya reportado (alreadyProcessed) → 200 sin error', async () => {
    const r = await notificar({ ...aprobadoCompleto, saleorReporte: () => Promise.resolve(json(reporte({ alreadyProcessed: true }))) })
    expect(r.status).toBe(200)
    expect(r.log.error).not.toHaveBeenCalled()
    expect(r.log.fatal).not.toHaveBeenCalled()
    expect(r.log.info).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('alreadyProcessed'))
  })

  it('segundo pago aprobado en la misma transacción → se reporta igual + revisión humana (fatal)', async () => {
    const ev = eventos()
    ev.data.transaction.events.push({ type: 'CHARGE_SUCCESS', pspReference: '555', amount: { amount: 120000, currency: 'COP' } })
    const r = await notificar({ ...aprobadoCompleto, saleorEventos: () => Promise.resolve(json(ev)) })
    expect(r.status).toBe(200)
    expect(r.mutaciones).toHaveLength(1)
    expect(r.mutaciones[0]!.variables.pspReference).toBe(PAGO_ID)
    expect(r.log.fatal).toHaveBeenCalledWith(
      expect.objectContaining({ revisionHumana: true, otrosPagos: ['555'] }),
      expect.stringContaining('Segundo pago aprobado en la misma transacción'),
    )
  })

  it('el mismo pago ya registrado como CHARGE_SUCCESS no se trata como segundo pago', async () => {
    const ev = eventos()
    ev.data.transaction.events.push({ type: 'CHARGE_SUCCESS', pspReference: PAGO_ID, amount: { amount: 120000, currency: 'COP' } })
    const r = await notificar({ ...aprobadoCompleto, saleorEventos: () => Promise.resolve(json(ev)) })
    expect(r.mutaciones).toHaveLength(1)
    expect(r.log.fatal).not.toHaveBeenCalled()
  })

  it('M1 (revisión de la parte 5): aprobado sobre una transacción ANULADA → se reporta + revisión humana (fatal), nunca en silencio', async () => {
    const ev = eventos()
    ev.data.transaction.events.push({ type: 'CANCEL_SUCCESS', pspReference: '555', amount: { amount: 120000, currency: 'COP' } })
    const r = await notificar({ ...aprobadoCompleto, saleorEventos: () => Promise.resolve(json(ev)) })
    expect(r.status).toBe(200)
    expect(r.mutaciones).toHaveLength(1)
    expect(r.log.fatal).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.stringContaining('transacción anulada'))
  })

  it('INCORRECT_DETAILS de Saleor → 200 + revisión humana (fatal)', async () => {
    const errores = [{ field: 'amount', message: 'x', code: CODIGO_IMPORTE_INCONSISTENTE }]
    const r = await notificar({ ...aprobadoCompleto, saleorReporte: () => Promise.resolve(json(reporte({ errors: errores }))) })
    expect(r.status).toBe(200)
    expect(r.log.fatal).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })
})

describe('contrastes: lo que no cuadra no se reporta como éxito', () => {
  it.each<[string, Escenario]>([
    ['importe de MP distinto', { mp: () => Promise.resolve(json(pago({ transaction_amount: 100000 }))) }],
    ['moneda de MP distinta', { mp: () => Promise.resolve(json(pago({ currency_id: 'USD' }))) }],
    ['referencia ajena', { mp: () => Promise.resolve(json(pago({ external_reference: 'otra-integracion-1' }))) }],
    ['moneda de Saleor distinta', { saleorEventos: () => Promise.resolve(json(eventos(120000, 'USD'))) }],
    ['importe de Saleor con decimales reales', { saleorEventos: () => Promise.resolve(json(eventos(120000.5))) }],
    ['transacción inexistente en Saleor', { saleorEventos: () => Promise.resolve(json({ data: { transaction: null } })) }],
    ['MP devuelve otro id de pago', { mp: () => Promise.resolve(json(pago({ id: 42 }))) }],
  ])('%s → 200 + revisión humana, sin mutación', async (_caso, cambio) => {
    const r = await notificar({ ...aprobadoCompleto, ...cambio })
    expect(r.status).toBe(200)
    expect(r.mutaciones).toEqual([])
    const ruidosos = [...r.log.fatal.mock.calls, ...r.log.error.mock.calls]
    expect(ruidosos.some(([campos]) => (campos as { revisionHumana?: boolean }).revisionHumana === true)).toBe(true)
  })

  it('dos solicitudes de cobro con importes distintos → ambiguo, no se reporta', async () => {
    const ev = eventos()
    ev.data.transaction.events.push({ type: 'CHARGE_REQUEST', pspReference: 'pref-2', amount: { amount: 90000, currency: 'COP' } })
    const r = await notificar({ ...aprobadoCompleto, saleorEventos: () => Promise.resolve(json(ev)) })
    expect(r.status).toBe(200)
    expect(r.mutaciones).toEqual([])
  })
})

describe('estados no aprobados', () => {
  // `rejected` y `cancelled` no son fallo definitivo: el comprador puede reintentar sobre la misma preferencia.
  it.each(['rejected', 'cancelled', 'pending', 'in_process', 'authorized'])('%s → 200 sin reportar, sin consultar Saleor ni pedir revisión', async (status) => {
    const r = await notificar({ ...aprobadoCompleto, mp: () => Promise.resolve(json(pago({ status }))) })
    expect(r.status).toBe(200)
    expect(r.fetchSaleor).not.toHaveBeenCalled()
    expect(r.log.error).not.toHaveBeenCalled()
    expect(r.log.fatal).not.toHaveBeenCalled()
  })

  it.each(['refunded', 'in_mediation', 'charged_back'])('%s → 200 + revisión humana, sin reportar', async (status) => {
    const r = await notificar({ ...aprobadoCompleto, mp: () => Promise.resolve(json(pago({ status }))) })
    expect(r.status).toBe(200)
    expect(r.fetchSaleor).not.toHaveBeenCalled()
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('estado desconocido → 200 con aviso, sin reportar', async () => {
    const r = await notificar({ ...aprobadoCompleto, mp: () => Promise.resolve(json(pago({ status: 'nuevo_estado' }))) })
    expect(r.status).toBe(200)
    expect(r.fetchSaleor).not.toHaveBeenCalled()
    expect(r.log.warn).toHaveBeenCalled()
  })
})

describe('fallos transitorios → 5xx para que Mercado Pago reintente', () => {
  it.each<[string, () => Promise<Response>]>([
    ['MP caído (red)', () => Promise.reject(new TypeError('fetch failed'))],
    ['MP 500', () => Promise.resolve(json({ message: 'x' }, 500))],
    ['MP 429', () => Promise.resolve(json({ message: 'x' }, 429))],
    ['MP 401 (credenciales nuestras)', () => Promise.resolve(json({ message: 'x' }, 401))],
    ['MP 2xx con cuerpo raro', () => Promise.resolve(json({ nada: true }))],
  ])('%s → 500 sin tocar Saleor', async (_caso, mp) => {
    const r = await notificar({ ...aprobadoCompleto, mp })
    expect(r.status).toBe(500)
    expect(r.fetchSaleor).not.toHaveBeenCalled()
  })

  it('data.id firmado pero no numérico → 200 + revisión humana, sin red', async () => {
    const id = 'abc'
    const r = await notificar({
      ...aprobadoCompleto,
      query: { 'data.id': id, type: 'payment' },
      headers: { 'x-signature': firmar(id), 'x-request-id': REQUEST_ID },
    })
    expect(r.status).toBe(200)
    expect(r.fetchMp).not.toHaveBeenCalled()
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it('un error HTTP de MP se loguea por clase y status, nunca con su cuerpo', async () => {
    const r = await notificar({ ...aprobadoCompleto, mp: () => Promise.resolve(json({ payer: { email: 'comprador@example.com' } }, 500)) })
    expect(r.status).toBe(500)
    expect(r.log.warn).toHaveBeenCalledWith({ tipo: 'MercadoPagoHttpError', status: 500 }, expect.any(String))
    expect(JSON.stringify(r.log.warn.mock.calls)).not.toContain('comprador@example.com')
  })

  it('MP 404 de un pago notificado → 200 + revisión humana (ningún reintento converge)', async () => {
    const r = await notificar({ ...aprobadoCompleto, mp: () => Promise.resolve(json({ message: 'not found' }, 404)) })
    expect(r.status).toBe(200)
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.any(String))
  })

  it.each<[string, Partial<Escenario>]>([
    ['Saleor caído al leer eventos', { saleorEventos: () => Promise.reject(new TypeError('fetch failed')) }],
    ['Saleor 502 al reportar', { saleorReporte: () => Promise.resolve(json({}, 502)) }],
    ['Saleor caído al reportar', { saleorReporte: () => Promise.reject(new TypeError('fetch failed')) }],
  ])('%s → 500', async (_caso, cambio) => {
    const r = await notificar({ ...aprobadoCompleto, ...cambio })
    expect(r.status).toBe(500)
  })

  it('token de Saleor rechazado (PermissionDenied) → 500 + revisión humana', async () => {
    const denegado = { errors: [{ message: 'x', extensions: { exception: { code: 'PermissionDenied' } } }] }
    const r = await notificar({ ...aprobadoCompleto, saleorReporte: () => Promise.resolve(json(denegado)) })
    expect(r.status).toBe(500)
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ revisionHumana: true }), expect.stringContaining('SALEOR_APP_TOKEN'))
  })
})

describe('logs sin datos personales', () => {
  it('ningún log lleva el cuerpo, la firma, el token ni el email del pagador', async () => {
    const r = await notificar(aprobadoCompleto)
    const texto = JSON.stringify([r.log.info, r.log.warn, r.log.error, r.log.fatal, r.log.child].map((f) => f.mock.calls))
    expect(texto).not.toContain('comprador@example.com')
    expect(texto).not.toContain(firmar(PAGO_ID))
    expect(texto).not.toContain('tok-ficticio')
    expect(texto).not.toContain(SECRETO)
  })
})

// ─── Contrato de variables (B-1327, como apps/wompi/src/lib/contrato-variables.test.ts) ─────────────────────────
const DIR_FIXTURES = fileURLToPath(new URL('../../contrato-variables/', import.meta.url))
const CASOS = [{ caso: 'notificacion_aprobada', escenario: aprobadoCompleto }]

describe('contrato de variables de transactionEventReport (B-1327)', () => {
  it.each(CASOS.map((c) => [`${c.caso}.json`, c] as const))('%s', async (nombre, c) => {
    const r = await notificar(c.escenario)
    expect(r.mutaciones).toHaveLength(1)
    const { query, variables } = r.mutaciones[0]!
    const fixture = { mutacion: 'transactionEventReport', caso: c.caso, documento: query.replace(/\s+/g, ' ').trim(), variables }
    await expect(JSON.stringify(fixture, null, 2) + '\n').toMatchFileSnapshot(DIR_FIXTURES + nombre)
  })

  it('no quedan fixtures huérfanas', () => {
    expect(readdirSync(DIR_FIXTURES).sort()).toEqual(CASOS.map((c) => `${c.caso}.json`).sort())
  })
})
