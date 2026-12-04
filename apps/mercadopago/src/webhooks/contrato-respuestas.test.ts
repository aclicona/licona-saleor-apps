import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Contrato de respuestas síncronas (B-1303), versión de mercadopago (B-430 parte 3, B-2820).
 *
 * Saleor valida lo que esta App le devuelve con esquemas pydantic del fork y DESCARTA en silencio lo que no encaja.
 * Cada respuesta representativa se congela en `contrato-respuestas/*.json`; el validador
 * `scripts/contrato-respuestas/validar.py` del repo raíz de ecommerce (que recoge `apps/*\/contrato-respuestas`)
 * las pasa por los esquemas reales del fork. Un cambio en un handler cambia el JSON y este test falla hasta que se
 * revise (y se regenere con `vitest -u`) el contrato.
 */

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

// Único valor aleatorio en una respuesta: la referencia sintética de los REFUND/CANCEL_FAILURE (B-2877).
vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomUUID: () => '00000000-0000-4000-8000-000000000000',
}))

import type { ConfigPagos } from '../config.js'
import { referenciaParaMercadoPago } from '../lib/referencia.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import { URL_API_MERCADOPAGO, type FetchFn } from '../mercadopago/cliente.js'
import { manejadoresSincronos } from './sincronos.js'

const DIR_FIXTURES = fileURLToPath(new URL('../../contrato-respuestas/', import.meta.url))
const ENCENDIDA: ConfigPagos = { activa: true, mercadopago: { accessToken: 'TEST-token', webhookSecret: 's', publicKey: 'p', appUrl: 'https://mp.example.test', storefrontUrl: 'https://tienda.example.test' } }
const APAGADA: ConfigPagos = { activa: false }
const AHORA = new Date('2026-12-03T12:00:00.000Z')

const TX_ID = Buffer.from('TransactionItem:5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f').toString('base64')
const OTRA_ID = Buffer.from('TransactionItem:00000000-0000-4000-8000-000000000002').toString('base64')
const APP_ID = 'QXBwOjE='
const PREF = { id: '202809963-920c288b-4ebb-40be-966f-700250fa5370', init_point: 'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=202809963-920c288b-4ebb-40be-966f-700250fa5370' }

const INICIO = {
  transaction: { id: TX_ID, pspReference: '' },
  recipient: { id: APP_ID },
  sourceObject: { id: Buffer.from('Checkout:1').toString('base64'), email: 'cliente@example.com', transactions: [] as unknown[] },
  action: { amount: 120_000, currency: 'COP' },
  data: null,
}
const OTRA_VIVA = {
  id: OTRA_ID,
  pspReference: 'pref-otra',
  createdAt: new Date(AHORA.getTime() - 5 * 60_000).toISOString(),
  createdBy: { __typename: 'App', id: APP_ID },
  events: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: 'pref-otra', createdBy: { __typename: 'App', id: APP_ID } }],
}
const PROCESO = { transaction: { id: TX_ID, pspReference: PREF.id }, action: { amount: 120_000, currency: 'COP' }, data: null }
const ACCION = { transaction: { id: TX_ID, pspReference: '1234567890' }, action: { amount: 3000 } }
// Clave de idempotencia de la acción (Saleor ≥ 3.23; revisión de seguridad H1): la referencia sin id del reembolso la lleva.
const CLAVE_SALEOR = '0b6f6f3c-6c2a-4a8e-9a3e-1f2e3d4c5b6a'
const REEMBOLSO = { transaction: { id: TX_ID, pspReference: '1234567890' }, action: { amount: 120_000, currency: 'COP' }, idempotencyKey: CLAVE_SALEOR }
const ANULACION = { transaction: { id: TX_ID, pspReference: PREF.id }, action: { amount: 120_000, currency: 'COP' }, idempotencyKey: CLAVE_SALEOR }
const pagoAprobado = (payment_type_id = 'credit_card') => ({ ...pago(1234567890, 'approved'), transaction_amount_refunded: 0, payment_type_id })

const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })
const pago = (id: number, status: string, referencia = referenciaParaMercadoPago(TX_ID)) => ({
  id,
  status,
  external_reference: referencia,
  transaction_amount: 120_000,
  currency_id: 'COP',
})
const busqueda = (...results: unknown[]) => json({ results, paging: { total: results.length } })

/** Respuesta de Mercado Pago por tipo de petición; lo no preparado falla como error de red. */
type Red = Partial<Record<'crear' | 'buscar' | 'preferencia' | 'vencer' | 'pago' | 'reembolsar' | 'cancelar', () => Response>>

function fetchDoble(red: Red): FetchFn {
  return (url, init) => {
    const u = String(url)
    // Anulación (M1): vencer la preferencia es un PUT sobre ella.
    if (init.method === 'PUT' && u.startsWith(`${URL_API_MERCADOPAGO}/checkout/preferences/`)) {
      return red.vencer ? Promise.resolve(red.vencer()) : Promise.reject(new TypeError('fetch failed'))
    }
    const r =
      init.method === 'POST' && u === `${URL_API_MERCADOPAGO}/checkout/preferences`
        ? red.crear
        : u.startsWith(`${URL_API_MERCADOPAGO}/v1/payments/search?`)
          ? red.buscar
          : u.startsWith(`${URL_API_MERCADOPAGO}/checkout/preferences/`)
            ? red.preferencia
            : init.method === 'POST' && /\/v1\/payments\/\d+\/refunds$/.test(u)
              ? red.reembolsar
              : init.method === 'PUT' && /\/v1\/payments\/\d+$/.test(u)
                ? red.cancelar
                : init.method === 'GET' && /\/v1\/payments\/\d+$/.test(u)
                  ? red.pago
                  : undefined
    return r ? Promise.resolve(r()) : Promise.reject(new TypeError('fetch failed'))
  }
}

interface Caso {
  evento: string
  caso: string
  ruta: string
  body: unknown
  config?: ConfigPagos
  red?: Red
}

const CASOS: Caso[] = [
  { evento: 'PAYMENT_GATEWAY_INITIALIZE_SESSION', caso: 'no_disponible', ruta: RUTAS_WEBHOOKS.paymentGatewayInitialize, body: {}, config: APAGADA },

  { evento: 'TRANSACTION_INITIALIZE_SESSION', caso: 'accion_requerida', ruta: RUTAS_WEBHOOKS.transactionInitialize, body: INICIO, red: { crear: () => json(PREF, 201) } },
  { evento: 'TRANSACTION_INITIALIZE_SESSION', caso: 'fallo_moneda', ruta: RUTAS_WEBHOOKS.transactionInitialize, body: { ...INICIO, action: { amount: 120_000, currency: 'USD' } } },
  {
    evento: 'TRANSACTION_INITIALIZE_SESSION',
    caso: 'fallo_pago_en_curso',
    ruta: RUTAS_WEBHOOKS.transactionInitialize,
    body: { ...INICIO, sourceObject: { ...INICIO.sourceObject, transactions: [OTRA_VIVA] } },
    red: { buscar: () => busqueda(pago(1, 'pending', referenciaParaMercadoPago(OTRA_ID))) },
  },
  { evento: 'TRANSACTION_INITIALIZE_SESSION', caso: 'fallo_sin_inicio', ruta: RUTAS_WEBHOOKS.transactionInitialize, body: INICIO, red: { crear: () => json({}, 503) } },
  { evento: 'TRANSACTION_INITIALIZE_SESSION', caso: 'fallo_no_disponible', ruta: RUTAS_WEBHOOKS.transactionInitialize, body: INICIO, config: APAGADA },

  { evento: 'TRANSACTION_PROCESS_SESSION', caso: 'exito', ruta: RUTAS_WEBHOOKS.transactionProcess, body: PROCESO, red: { buscar: () => busqueda(pago(1234567890, 'approved')) } },
  {
    evento: 'TRANSACTION_PROCESS_SESSION',
    caso: 'rechazado_reintento',
    ruta: RUTAS_WEBHOOKS.transactionProcess,
    body: PROCESO,
    red: { buscar: () => busqueda(pago(1234567890, 'rejected')), preferencia: () => json(PREF) },
  },
  {
    evento: 'TRANSACTION_PROCESS_SESSION',
    caso: 'pendiente',
    ruta: RUTAS_WEBHOOKS.transactionProcess,
    body: PROCESO,
    red: { buscar: () => busqueda(pago(1234567890, 'in_process')), preferencia: () => json(PREF) },
  },
  { evento: 'TRANSACTION_PROCESS_SESSION', caso: 'desconocido', ruta: RUTAS_WEBHOOKS.transactionProcess, body: PROCESO, red: { buscar: () => json({}, 503) } },
  {
    evento: 'TRANSACTION_PROCESS_SESSION',
    caso: 'sin_pago_sin_psp',
    ruta: RUTAS_WEBHOOKS.transactionProcess,
    body: { ...PROCESO, transaction: { id: TX_ID, pspReference: '' } },
    red: { buscar: () => busqueda() },
  },
  { evento: 'TRANSACTION_PROCESS_SESSION', caso: 'fallo_no_disponible', ruta: RUTAS_WEBHOOKS.transactionProcess, body: PROCESO, config: APAGADA },

  { evento: 'TRANSACTION_CHARGE_REQUESTED', caso: 'fallo_sin_captura', ruta: RUTAS_WEBHOOKS.transactionCharge, body: ACCION },
  { evento: 'TRANSACTION_REFUND_REQUESTED', caso: 'fallo_no_disponible', ruta: RUTAS_WEBHOOKS.transactionRefund, body: ACCION, config: APAGADA },
  { evento: 'TRANSACTION_CANCELATION_REQUESTED', caso: 'fallo_no_disponible', ruta: RUTAS_WEBHOOKS.transactionCancel, body: ACCION, config: APAGADA },

  // Parte 5 (B-2822): reembolso y anulación con la App encendida.
  {
    evento: 'TRANSACTION_REFUND_REQUESTED',
    caso: 'exito',
    ruta: RUTAS_WEBHOOKS.transactionRefund,
    body: REEMBOLSO,
    red: { pago: () => json(pagoAprobado()), reembolsar: () => json({ id: 2000001, status: 'approved' }, 201) },
  },
  {
    evento: 'TRANSACTION_REFUND_REQUESTED',
    caso: 'asincrono_en_proceso',
    ruta: RUTAS_WEBHOOKS.transactionRefund,
    body: REEMBOLSO,
    red: { pago: () => json(pagoAprobado()), reembolsar: () => json({ id: 2000002, status: 'in_process' }, 201) },
  },
  {
    evento: 'TRANSACTION_REFUND_REQUESTED',
    caso: 'desconocido_sin_id',
    ruta: RUTAS_WEBHOOKS.transactionRefund,
    body: REEMBOLSO,
    red: { pago: () => json(pagoAprobado()), reembolsar: () => json({}, 502) },
  },
  {
    evento: 'TRANSACTION_REFUND_REQUESTED',
    caso: 'fallo_medio_no_reembolsable',
    ruta: RUTAS_WEBHOOKS.transactionRefund,
    body: REEMBOLSO,
    red: { pago: () => json(pagoAprobado('bank_transfer')) },
  },
  {
    evento: 'TRANSACTION_REFUND_REQUESTED',
    caso: 'fallo_no_aprobado',
    ruta: RUTAS_WEBHOOKS.transactionRefund,
    body: REEMBOLSO,
    red: { pago: () => json(pagoAprobado()), reembolsar: () => json({ id: 2000003, status: 'rejected' }, 201) },
  },
  {
    evento: 'TRANSACTION_CANCELATION_REQUESTED',
    caso: 'exito',
    ruta: RUTAS_WEBHOOKS.transactionCancel,
    body: ANULACION,
    red: { buscar: () => busqueda(pago(1234567890, 'pending')), vencer: () => json(PREF), cancelar: () => json(pago(1234567890, 'cancelled')) },
  },
  {
    evento: 'TRANSACTION_CANCELATION_REQUESTED',
    caso: 'fallo_ya_cobrado',
    ruta: RUTAS_WEBHOOKS.transactionCancel,
    body: ANULACION,
    red: { buscar: () => busqueda(pago(1234567890, 'approved')) },
  },
]

async function respuestaDe({ ruta, body, config = ENCENDIDA, red = {} }: Caso): Promise<unknown> {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: '{}', body, headers: {}, log } as unknown as FastifyRequest
  let enviado: unknown
  let status = 200
  const reply = {
    status: (s: number) => ((status = s), reply),
    send: (p: unknown) => ((enviado = p), reply),
  }
  await manejadoresSincronos(config, { fetchFn: fetchDoble(red), ahora: () => AHORA })[ruta]!(req, reply as unknown as FastifyReply)
  expect(status).toBe(200) // una respuesta contractual nunca es un 401
  return enviado
}

const archivo = (c: Pick<Caso, 'evento' | 'caso'>) => `${c.evento}__${c.caso}.json`

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('APP_URL', 'https://mp.example.test')
  vi.stubEnv('STOREFRONT_URL', 'https://tienda.example.test')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('contrato de respuestas síncronas con Saleor (B-1303, mercadopago)', () => {
  it.each(CASOS.map((c) => [archivo(c), c] as const))('%s', async (_nombre, c) => {
    const fixture = { evento: c.evento, caso: c.caso, respuesta: await respuestaDe(c) }
    await expect(JSON.stringify(fixture, null, 2) + '\n').toMatchFileSnapshot(DIR_FIXTURES + archivo(c))
  })

  it('no quedan fixtures huérfanas ni casos duplicados', () => {
    const esperados = CASOS.map(archivo)
    expect(new Set(esperados).size).toBe(esperados.length)
    expect(readdirSync(DIR_FIXTURES).sort()).toEqual([...esperados].sort())
  })
})
