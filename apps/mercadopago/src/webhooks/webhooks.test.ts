import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigPagos } from '../config.js'
import { RUTAS_WEBHOOKS } from '../manifest.js'
import { MENSAJE_NO_DISPONIBLE } from '../lib/respuestas.js'
import { manejadoresSincronos } from './sincronos.js'

const verificar = vi.mocked(verifySaleorWebhook)

const APAGADA: ConfigPagos = { activa: false }
const ENCENDIDA: ConfigPagos = {
  activa: true,
  mercadopago: { accessToken: 'APP_USR-token-de-prueba', webhookSecret: 'secreto', publicKey: 'APP_USR-publica', appUrl: 'https://mp.example.test', storefrontUrl: 'https://tienda.example.test' },
}

/**
 * Webhooks que aún no se atienden con la App encendida (gateway: parte 6). Reembolso y anulación responden por su
 * cuenta desde la parte 5 (B-2822, `reembolso-anulacion.test.ts`).
 */
const SIGUEN_APAGADOS_ENCENDIDA = new Set<string>([RUTAS_WEBHOOKS.paymentGatewayInitialize])

const FIRMA = 'cabecera..firma'
const DATO_SENSIBLE = 'correo-del-comprador@ejemplo.co'
const CUERPO = {
  sourceObject: { id: 'Q2hlY2tvdXQ6MQ==', email: DATO_SENSIBLE },
  transaction: { id: 'VHJhbnNhY3Rpb246MQ==', pspReference: '' },
  action: { amount: 120000, currency: 'COP' },
  data: {},
}
const RAW = JSON.stringify(CUERPO)

/** Ruta → respuesta esperada con firma válida y la App apagada (y encendida en `SIGUEN_APAGADOS_ENCENDIDA`). */
const ESPERADO: Record<string, unknown> = {
  [RUTAS_WEBHOOKS.paymentGatewayInitialize]: { data: { disponible: false } },
  [RUTAS_WEBHOOKS.transactionInitialize]: { result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_NO_DISPONIBLE },
  [RUTAS_WEBHOOKS.transactionProcess]: { result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_NO_DISPONIBLE },
  [RUTAS_WEBHOOKS.transactionCharge]: { result: 'CHARGE_FAILURE', amount: 120000, message: MENSAJE_NO_DISPONIBLE },
  // B-2877: referencia sintética única por solicitud (Saleor deduplica por psp + tipo); CHARGE_FAILURE no la lleva.
  [RUTAS_WEBHOOKS.transactionRefund]: {
    result: 'REFUND_FAILURE', amount: 120000, pspReference: expect.stringMatching(/:reembolso-fallido:[0-9a-f-]{36}$/), message: MENSAJE_NO_DISPONIBLE,
  },
  [RUTAS_WEBHOOKS.transactionCancel]: {
    result: 'CANCEL_FAILURE', amount: 120000, pspReference: expect.stringMatching(/:anulacion-fallida:[0-9a-f-]{36}$/), message: MENSAJE_NO_DISPONIBLE,
  },
}

function llamar(config: ConfigPagos, ruta: string, cuerpo: unknown = CUERPO, raw = RAW) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: raw, body: cuerpo, headers: { 'saleor-signature': FIRMA }, log } as unknown as FastifyRequest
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
  const promesa = manejadoresSincronos(config)[ruta](req, reply as unknown as FastifyReply)
  return { promesa, log, estado }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SALEOR_API_URL', 'https://saleor.example.com/graphql/')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('hay un caso esperado por cada handler registrado', () => {
  expect(Object.keys(manejadoresSincronos(APAGADA)).sort()).toEqual(Object.keys(ESPERADO).sort())
})

describe.each(Object.entries(ESPERADO))('%s', (ruta, esperado) => {
  it('verifica con el cuerpo crudo, la cabecera Saleor-Signature y SALEOR_API_URL', async () => {
    verificar.mockResolvedValue(undefined)
    await llamar(APAGADA, ruta).promesa
    expect(verificar).toHaveBeenCalledWith(RAW, FIRMA, 'https://saleor.example.com/graphql/')
  })

  it.each([
    ['firma inválida', new SaleorWebhookError('Webhook signature verification failed', undefined, 'invalid_signature')],
    ['sin firma', new SaleorWebhookError('Missing Saleor-Signature header', undefined, 'missing_signature')],
    ['error inesperado', new Error('boom')],
  ])('%s → 401, sin respuesta de pago y log de aviso', async (_t, err) => {
    verificar.mockRejectedValue(err)
    for (const config of [APAGADA, ENCENDIDA]) {
      const { promesa, estado, log } = llamar(config, ruta)
      await promesa
      expect(estado.status).toBe(401)
      expect(estado.body).toEqual({ error: 'Invalid signature' })
      expect(log.warn).toHaveBeenCalled()
    }
  })

  it('firma válida y App apagada → respuesta fija de no disponible', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado, log } = llamar(APAGADA, ruta)
    await promesa
    expect(estado.status).toBe(200)
    expect(estado.body).toEqual(esperado)
    expect(log.info).toHaveBeenCalledWith({ estado: 'apagada', interruptor: false }, expect.stringMatching(/^Mercado Pago apagado/))
  })

  // Con el interruptor encendido, initialize/process/charge ya responden por su cuenta (parte 3, `pago-mercadopago.test.ts`).
  it.skipIf(!SIGUEN_APAGADOS_ENCENDIDA.has(ruta))('firma válida e interruptor encendido → la MISMA respuesta fija, y lo avisa', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado, log } = llamar(ENCENDIDA, ruta)
    await promesa
    expect(estado.status).toBe(200)
    expect(estado.body).toEqual(esperado)
    expect(log.warn).toHaveBeenCalledWith({ estado: 'apagada', interruptor: true }, expect.stringMatching(/^Mercado Pago apagado/))
  })

  it('no hace ninguna llamada de red además de la verificación de firma', async () => {
    const fetchEspia = vi.spyOn(globalThis, 'fetch')
    verificar.mockResolvedValue(undefined)
    await llamar(ENCENDIDA, ruta).promesa
    expect(fetchEspia).not.toHaveBeenCalled()
  })

  it('correlaciona y nunca escribe el cuerpo ni la firma en el log', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, log } = llamar(ENCENDIDA, ruta)
    await promesa
    expect(log.child).toHaveBeenCalledWith(expect.objectContaining({ checkoutId: 'Q2hlY2tvdXQ6MQ==', transactionId: 'VHJhbnNhY3Rpb246MQ==' }))
    const todo = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls, log.child.mock.calls])
    expect(todo).not.toContain(DATO_SENSIBLE)
    expect(todo).not.toContain(FIRMA)
    expect(todo).not.toContain('APP_USR-token-de-prueba')
  })
})

describe('importe de la respuesta', () => {
  it('sale del action.amount del evento', async () => {
    verificar.mockResolvedValue(undefined)
    const cuerpo = { ...CUERPO, action: { amount: 3000, currency: 'COP' } }
    const { promesa, estado } = llamar(APAGADA, RUTAS_WEBHOOKS.transactionRefund, cuerpo, JSON.stringify(cuerpo))
    await promesa
    expect(estado.body).toEqual({
      result: 'REFUND_FAILURE', amount: 3000, pspReference: expect.stringMatching(/:reembolso-fallido:/), message: MENSAJE_NO_DISPONIBLE,
    })
  })

  it('con un payload sin action responde el fallo sin inventar importe (no lanza)', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado } = llamar(APAGADA, RUTAS_WEBHOOKS.transactionCharge, {}, '{}')
    await promesa
    expect(estado.status).toBe(200)
    expect(estado.body).toEqual({ result: 'CHARGE_FAILURE', message: MENSAJE_NO_DISPONIBLE })
  })
})
