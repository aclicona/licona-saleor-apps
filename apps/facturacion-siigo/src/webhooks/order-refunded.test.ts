import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import type { ClienteSaleorNotaCredito } from '../lib/saleor-client.js'
import { crearManejadorOrderRefunded } from './order-refunded.js'

const verificar = vi.mocked(verifySaleorWebhook)
const CUERPO = { order: { id: 'T3JkZXI6MQ==' } }

function cliente(): ClienteSaleorNotaCredito {
  return {
    leerPedidoDevolucion: vi.fn(async () => ({
      id: 'T3JkZXI6MQ==',
      numero: '1234',
      moneda: 'COP',
      totalDevuelto: 1000,
      marcaCruda: JSON.stringify({ estado: 'emitida', siigoId: 's1', nombre: 'FV-1-1', intentos: 1 }),
      notaCruda: null,
    })),
    escribirNotaCredito: vi.fn(),
    buscarPedidoPorNumero: vi.fn(),
    listarPedidosConNota: vi.fn(),
  }
}

function llamar(handler: ReturnType<typeof crearManejadorOrderRefunded>, body: unknown = CUERPO) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: JSON.stringify(body), body, headers: { 'saleor-signature': 'a..b' }, log } as unknown as FastifyRequest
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
  return { promesa: handler(req, reply as unknown as FastifyReply), estado, log }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SALEOR_API_URL', 'https://saleor.example.com/graphql/')
})

describe('ORDER_REFUNDED', () => {
  it('firma inválida → 401 sin tocar Saleor', async () => {
    verificar.mockRejectedValue(new SaleorWebhookError('x', undefined, 'invalid_signature'))
    const construir = vi.fn(cliente)
    const { promesa, estado } = llamar(crearManejadorOrderRefunded({ construirCliente: construir }))
    await promesa
    expect(estado.status).toBe(401)
    expect(construir).not.toHaveBeenCalled()
  })

  it('sin order.id → 200 omitida', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado } = llamar(crearManejadorOrderRefunded({ construirCliente: cliente }), {})
    await promesa
    expect(estado).toMatchObject({ status: 200, body: { notaCredito: 'omitida', motivo: 'sin_order_id' } })
  })

  it('pedido facturado con devolución → 200 avisada, con el literal «revisión humana» en el log', async () => {
    verificar.mockResolvedValue(undefined)
    const saleor = cliente()
    const { promesa, estado, log } = llamar(crearManejadorOrderRefunded({ construirCliente: () => saleor }))
    await promesa
    expect(estado).toMatchObject({ status: 200, body: { notaCredito: 'avisada' } })
    expect(saleor.escribirNotaCredito).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0][1]).toMatch(/revisión humana/)
  })

  it('cliente que no se puede construir → 503', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado } = llamar(
      crearManejadorOrderRefunded({
        construirCliente: () => {
          throw new Error('SALEOR_APP_TOKEN no configurada')
        },
      }),
    )
    await promesa
    expect(estado.status).toBe(503)
  })
})
