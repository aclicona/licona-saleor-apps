import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigFacturacion } from '../config.js'
import { crearManejadorOrderFullyPaid } from './order-fully-paid.js'

const verificar = vi.mocked(verifySaleorWebhook)

const APAGADA: ConfigFacturacion = { activa: false }
const ENCENDIDA: ConfigFacturacion = {
  activa: true,
  siigo: {
    username: 'u',
    accessKey: 'k',
    partnerId: 'p',
    apiUrl: 'https://api.siigo.com',
    documentoId: 1,
    vendedorId: 2,
    formaPagoId: 3,
    impuestoIvaId: 4,
    codigoEnvio: 'ENVIO',
    enviarDian: false,
  },
}

const CUERPO = { order: { id: 'T3JkZXI6MQ==' }, secreto: 'dato-del-cuerpo-que-no-se-loguea' }
const RAW = JSON.stringify(CUERPO)
const FIRMA = 'cabecera..firma'

function llamar(config: ConfigFacturacion, headers: Record<string, string> = { 'saleor-signature': FIRMA }) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: RAW, body: CUERPO, headers, log } as unknown as FastifyRequest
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
  const promesa = crearManejadorOrderFullyPaid(config)(req, reply as unknown as FastifyReply)
  return { promesa, log, estado }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SALEOR_API_URL', 'https://saleor.example.com/graphql/')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('ORDER_FULLY_PAID — firma', () => {
  it('verifica con el cuerpo crudo, la cabecera Saleor-Signature y SALEOR_API_URL', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa } = llamar(APAGADA)
    await promesa
    expect(verificar).toHaveBeenCalledWith(RAW, FIRMA, 'https://saleor.example.com/graphql/')
  })

  it.each([
    ['firma inválida', new SaleorWebhookError('Webhook signature verification failed', undefined, 'invalid_signature')],
    ['sin firma', new SaleorWebhookError('Missing Saleor-Signature header', undefined, 'missing_signature')],
    ['error inesperado', new Error('boom')],
  ])('%s → 401 y log de aviso', async (_t, err) => {
    verificar.mockRejectedValue(err)
    const { promesa, estado, log } = llamar(APAGADA)
    await promesa
    expect(estado.status).toBe(401)
    expect(estado.body).toEqual({ error: 'Invalid webhook signature' })
    expect(log.warn).toHaveBeenCalled()
  })

  it('el motivo de SaleorWebhookError queda en el log', async () => {
    verificar.mockRejectedValue(new SaleorWebhookError('x', undefined, 'unknown_key'))
    const { promesa, log } = llamar(APAGADA)
    await promesa
    expect(log.warn).toHaveBeenCalledWith({ motivo: 'unknown_key' }, 'x')
  })
})

describe('ORDER_FULLY_PAID — parte 1: nunca emite', () => {
  it('apagada: 200 y log «facturación apagada»', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado, log } = llamar(APAGADA)
    await promesa
    expect(estado.status).toBe(200)
    expect(estado.body).toEqual({ facturacion: 'apagada' })
    expect(log.info).toHaveBeenCalledWith({ estado: 'apagada', interruptor: false }, expect.stringMatching(/^Facturación apagada/))
  })

  it('con el interruptor en true sigue respondiendo «apagada» y lo avisa', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado, log } = llamar(ENCENDIDA)
    await promesa
    expect(estado.status).toBe(200)
    expect(estado.body).toEqual({ facturacion: 'apagada' })
    expect(log.warn).toHaveBeenCalledWith({ estado: 'apagada', interruptor: true }, expect.stringMatching(/^Facturación apagada/))
  })

  it('no hace ninguna llamada de red además de la verificación de firma', async () => {
    const fetchEspia = vi.spyOn(globalThis, 'fetch')
    verificar.mockResolvedValue(undefined)
    const { promesa } = llamar(ENCENDIDA)
    await promesa
    expect(fetchEspia).not.toHaveBeenCalled()
    fetchEspia.mockRestore()
  })

  it('correlaciona por orderId y nunca escribe el cuerpo en el log', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, log } = llamar(APAGADA)
    await promesa
    expect(log.child).toHaveBeenCalledWith({ webhook: 'order-fully-paid', orderId: 'T3JkZXI6MQ==' })
    const todo = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls, log.child.mock.calls])
    expect(todo).not.toContain('dato-del-cuerpo-que-no-se-loguea')
    expect(todo).not.toContain(FIRMA)
  })
})
