import { describe, expect, it, vi } from 'vitest'
import { listarPendientes, marcarNotaHecha, parsearArgumentosNotas } from './gestionar-notas.js'
import type { MarcaNotaCredito } from './nota-credito.js'
import type { ClienteSaleorNotaCredito, PedidoDevolucion } from './saleor-client.js'

const PENDIENTE: MarcaNotaCredito = { estado: 'pendiente_manual', importeAvisado: 50000, moneda: 'COP', avisadoEn: '2026-12-15T15:00:00.000Z' }
const AHORA = new Date('2026-12-16T10:00:00Z')

function cliente(parcial: Partial<ClienteSaleorNotaCredito>): ClienteSaleorNotaCredito {
  return {
    leerPedidoDevolucion: vi.fn(),
    escribirNotaCredito: vi.fn(),
    buscarPedidoPorNumero: vi.fn(),
    listarPedidosConNota: vi.fn(),
    ...parcial,
  }
}

const pedido = (notaCruda: string | null): PedidoDevolucion => ({ id: 'id1', numero: '1234', moneda: 'COP', totalDevuelto: 50000, marcaCruda: null, notaCruda })

describe('notas-credito CLI', () => {
  it('parsea --hecha y --desde; rechaza valores inválidos', () => {
    expect(parsearArgumentosNotas(['--hecha', '#1234'], AHORA).hecha).toBe(1234)
    expect(parsearArgumentosNotas([], AHORA).hecha).toBeNull()
    expect(parsearArgumentosNotas(['--desde', '2026-12-01'], AHORA).desde.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(() => parsearArgumentosNotas(['--hecha', 'abc'], AHORA)).toThrow()
    expect(() => parsearArgumentosNotas(['--desde', 'ayer'], AHORA)).toThrow()
  })

  it('lista solo las pendientes', async () => {
    const hecha = JSON.stringify({ ...PENDIENTE, estado: 'hecha' })
    const saleor = cliente({
      listarPedidosConNota: vi.fn(async () => [
        { id: 'a', numero: '1', notaCruda: JSON.stringify(PENDIENTE) },
        { id: 'b', numero: '2', notaCruda: hecha },
        { id: 'c', numero: '3', notaCruda: null },
      ]),
    })
    const lineas = await listarPendientes({ saleor }, AHORA)
    expect(lineas[0]).toContain('#1 nota crédito PENDIENTE')
    expect(lineas.join('\n')).not.toContain('#2')
    expect(lineas.join('\n')).not.toContain('#3')
  })

  it('sin pendientes lo dice', async () => {
    const saleor = cliente({ listarPedidosConNota: vi.fn(async () => []) })
    expect(await listarPendientes({ saleor }, AHORA)).toEqual(['Sin notas crédito pendientes.'])
  })

  it('--hecha marca la nota y conserva el importe avisado', async () => {
    const escribir = vi.fn()
    const saleor = cliente({ buscarPedidoPorNumero: vi.fn(async () => pedido(JSON.stringify(PENDIENTE))), escribirNotaCredito: escribir })
    const r = await marcarNotaHecha({ saleor, ahora: () => AHORA }, 1234)
    expect(r.ok).toBe(true)
    expect(escribir).toHaveBeenCalledWith('id1', { ...PENDIENTE, estado: 'hecha', hechaEn: '2026-12-16T10:00:00.000Z' })
  })

  it('--hecha sobre una ya hecha no escribe; sobre un pedido inexistente o sin aviso falla', async () => {
    const escribir = vi.fn()
    const hecha = cliente({ buscarPedidoPorNumero: vi.fn(async () => pedido(JSON.stringify({ ...PENDIENTE, estado: 'hecha' }))), escribirNotaCredito: escribir })
    expect((await marcarNotaHecha({ saleor: hecha }, 1234)).ok).toBe(true)
    const nada = cliente({ buscarPedidoPorNumero: vi.fn(async () => null), escribirNotaCredito: escribir })
    expect((await marcarNotaHecha({ saleor: nada }, 9)).ok).toBe(false)
    const sinAviso = cliente({ buscarPedidoPorNumero: vi.fn(async () => pedido(null)), escribirNotaCredito: escribir })
    expect((await marcarNotaHecha({ saleor: sinAviso }, 1234)).ok).toBe(false)
    expect(escribir).not.toHaveBeenCalled()
  })
})
