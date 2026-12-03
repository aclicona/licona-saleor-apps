import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@licona/webhook-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@licona/webhook-utils')>()),
  verifySaleorWebhook: vi.fn(),
}))

import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'
import type { ConfigFacturacion, ConfigSiigo } from '../config.js'
import type { MarcaFacturacion } from '../lib/idempotencia.js'
import type { ClienteSaleor } from '../lib/saleor-client.js'
import type { ClienteSiigo } from '../providers/siigo/cliente.js'
import { crearManejadorOrderFullyPaid, type ClientesEmision, type OpcionesManejador } from './order-fully-paid.js'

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
    preciosIncluyenIva: true,
    enviarDian: false,
  },
}

const CUERPO = { order: { id: 'T3JkZXI6MQ==' }, secreto: 'dato-del-cuerpo-que-no-se-loguea' }
const RAW = JSON.stringify(CUERPO)
const FIRMA = 'cabecera..firma'

/** Dobles que fallan el test si se les llama: prueban que apagada no toca Saleor ni Siigo. */
function clientesProhibidos() {
  const prohibido = () => {
    throw new Error('no se debía llamar')
  }
  const clientes: ClientesEmision = {
    saleor: { leerPedido: vi.fn(prohibido), escribirMarca: vi.fn(prohibido) } satisfies ClienteSaleor,
    siigo: { crearFactura: vi.fn(prohibido) } satisfies ClienteSiigo,
  }
  return { clientes, construir: vi.fn((_siigo: ConfigSiigo): ClientesEmision => clientes) }
}

function manejador(config: ConfigFacturacion, opciones: OpcionesManejador = {}) {
  return crearManejadorOrderFullyPaid(config, opciones)
}

function llamar(
  config: ConfigFacturacion,
  headers: Record<string, string> = { 'saleor-signature': FIRMA },
  handler = manejador(config, { construirClientes: clientesProhibidos().construir }),
  body: unknown = CUERPO,
) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  const req = { rawBody: RAW, body, headers, log } as unknown as FastifyRequest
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
  const promesa = handler(req, reply as unknown as FastifyReply)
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

describe('ORDER_FULLY_PAID — apagada', () => {
  it('apagada: 200 y log «facturación apagada»', async () => {
    verificar.mockResolvedValue(undefined)
    const { promesa, estado, log } = llamar(APAGADA)
    await promesa
    expect(estado.status).toBe(200)
    expect(estado.body).toEqual({ facturacion: 'apagada' })
    expect(log.info).toHaveBeenCalledWith({ estado: 'apagada', interruptor: false }, expect.stringMatching(/^Facturación apagada/))
  })

  it('apagada no construye clientes ni toca Saleor ni Siigo (dobles que fallan si se les llama)', async () => {
    verificar.mockResolvedValue(undefined)
    const { clientes, construir } = clientesProhibidos()
    const { promesa, estado } = llamar(APAGADA, undefined, manejador(APAGADA, { construirClientes: construir }))
    await promesa
    expect(estado.status).toBe(200)
    expect(construir).not.toHaveBeenCalled()
    expect(clientes.saleor.leerPedido).not.toHaveBeenCalled()
    expect(clientes.saleor.escribirMarca).not.toHaveBeenCalled()
    expect(clientes.siigo.crearFactura).not.toHaveBeenCalled()
  })

  it('apagada no hace ninguna llamada de red además de la verificación de firma', async () => {
    const fetchEspia = vi.spyOn(globalThis, 'fetch')
    verificar.mockResolvedValue(undefined)
    const { promesa } = llamar(APAGADA, undefined, crearManejadorOrderFullyPaid(APAGADA))
    await promesa
    expect(fetchEspia).not.toHaveBeenCalled()
    fetchEspia.mockRestore()
  })

  it('firma inválida con la app encendida: 401 sin construir clientes', async () => {
    verificar.mockRejectedValue(new SaleorWebhookError('x', undefined, 'invalid_signature'))
    const { construir } = clientesProhibidos()
    const { promesa, estado } = llamar(ENCENDIDA, undefined, manejador(ENCENDIDA, { construirClientes: construir }))
    await promesa
    expect(estado.status).toBe(401)
    expect(construir).not.toHaveBeenCalled()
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

describe('ORDER_FULLY_PAID — encendida (parte 3)', () => {
  function clientesQueEmiten(): ClientesEmision {
    let marca: string | null = null
    return {
      saleor: {
        leerPedido: vi.fn((id: string) => Promise.resolve({
          id,
          marcaCruda: marca,
          pedido: {
            number: '1001',
            moneda: 'COP',
            lineas: [{ sku: 'A', nombre: 'x', cantidad: 1, precioUnitario: { bruto: 1000, neto: 1000 } }],
            envio: { bruto: 0, neto: 0 },
            total: 1000,
            cliente: null,
          },
        })),
        escribirMarca: vi.fn((_id: string, m: MarcaFacturacion) => {
          marca = JSON.stringify(m)
          return Promise.resolve()
        }),
      },
      siigo: { crearFactura: vi.fn(() => Promise.resolve({ id: 'siigo-1' })) },
    }
  }

  it('emite y responde con el status del orquestador; los clientes se construyen una sola vez', async () => {
    verificar.mockResolvedValue(undefined)
    const clientes = clientesQueEmiten()
    const construir = vi.fn((_siigo: ConfigSiigo): ClientesEmision => clientes)
    const handler = manejador(ENCENDIDA, { construirClientes: construir })
    const a = llamar(ENCENDIDA, undefined, handler)
    await a.promesa
    expect(a.estado).toEqual({ status: 200, body: { facturacion: 'emitida' } })
    const b = llamar(ENCENDIDA, undefined, handler)
    await b.promesa
    expect(b.estado).toEqual({ status: 200, body: { facturacion: 'omitida', motivo: 'ya_emitida' } })
    expect(construir).toHaveBeenCalledTimes(1)
    expect(construir).toHaveBeenCalledWith(ENCENDIDA.activa && ENCENDIDA.siigo)
    expect(clientes.siigo.crearFactura).toHaveBeenCalledTimes(1)
  })

  it('si construir los clientes falla (falta SALEOR_APP_TOKEN…) → 503 y se reintenta en el siguiente webhook', async () => {
    verificar.mockResolvedValue(undefined)
    const clientes = clientesQueEmiten()
    const construir = vi
      .fn<[ConfigSiigo], ClientesEmision>()
      .mockImplementationOnce(() => {
        throw new Error('SALEOR_API_URL o SALEOR_APP_TOKEN no están configuradas')
      })
      .mockImplementation(() => clientes)
    const handler = manejador(ENCENDIDA, { construirClientes: construir })
    const a = llamar(ENCENDIDA, undefined, handler)
    await a.promesa
    expect(a.estado).toEqual({ status: 503, body: { facturacion: 'fallo_configuracion' } })
    const b = llamar(ENCENDIDA, undefined, handler)
    await b.promesa
    expect(b.estado.status).toBe(200)
  })

  it('el constructor por defecto es perezoso: encendida sin SALEOR_APP_TOKEN no lanza al crear el handler', async () => {
    vi.stubEnv('SALEOR_APP_TOKEN', '')
    verificar.mockResolvedValue(undefined)
    const handler = crearManejadorOrderFullyPaid(ENCENDIDA)
    const { promesa, estado } = llamar(ENCENDIDA, undefined, handler)
    await promesa
    expect(estado.status).toBe(503)
  })

  it('firmado pero sin order.id → 200 omitida, sin construir clientes', async () => {
    verificar.mockResolvedValue(undefined)
    const { construir } = clientesProhibidos()
    const { promesa, estado } = llamar(ENCENDIDA, undefined, manejador(ENCENDIDA, { construirClientes: construir }), { order: {} })
    await promesa
    expect(estado).toEqual({ status: 200, body: { facturacion: 'omitida', motivo: 'sin_order_id' } })
    expect(construir).not.toHaveBeenCalled()
  })
})
