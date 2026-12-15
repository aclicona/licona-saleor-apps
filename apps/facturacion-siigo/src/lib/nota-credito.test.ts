import { describe, expect, it, vi } from 'vitest'
import type { MarcaFacturacion } from './idempotencia.js'
import { CLAVE_NOTA_CREDITO, crearAvisadorNotaCredito, decidirAviso, leerNota, type MarcaNotaCredito } from './nota-credito.js'
import { ErrorSaleor, type ClienteSaleorNotaCredito, type PedidoDevolucion } from './saleor-client.js'

const EMITIDA: MarcaFacturacion = { estado: 'emitida', siigoId: 'abc-123', nombre: 'FV-1-123', intentos: 1 }
const AHORA = new Date('2026-12-15T15:00:00Z')

function pedido(parcial: Partial<PedidoDevolucion> = {}): PedidoDevolucion {
  return {
    id: 'T3JkZXI6MQ==',
    numero: '1234',
    moneda: 'COP',
    totalDevuelto: 50000,
    marcaCruda: JSON.stringify(EMITIDA),
    notaCruda: null,
    ...parcial,
  }
}

/** Saleor en memoria: la escritura actualiza lo que leerá la siguiente lectura (prueba el «no se repite»). */
function saleorFalso(inicial: PedidoDevolucion | null) {
  let actual = inicial
  const escribirNotaCredito = vi.fn(async (_id: string, nota: MarcaNotaCredito) => {
    if (actual) actual = { ...actual, notaCruda: JSON.stringify(nota) }
  })
  const cliente: ClienteSaleorNotaCredito = {
    leerPedidoDevolucion: vi.fn(async () => actual),
    escribirNotaCredito,
    buscarPedidoPorNumero: vi.fn(),
    listarPedidosConNota: vi.fn(),
  }
  return { cliente, escribirNotaCredito, devolver: (total: number) => void (actual = actual && { ...actual, totalDevuelto: total }) }
}

function logFalso() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

describe('decidirAviso', () => {
  it('pedido sin factura (sin marca) → no avisa', () => {
    expect(decidirAviso(null, null, 1000)).toEqual({ avisar: false, motivo: 'sin_factura_emitida' })
  })
  it.each(['en_curso', 'pendiente', 'error', 'revision_humana'] as const)('marca %s → no avisa', (estado) => {
    expect(decidirAviso(JSON.stringify({ estado, intentos: 1 }), null, 1000).avisar).toBe(false)
  })
  it('marca ilegible → no avisa', () => {
    expect(decidirAviso('{roto', null, 1000)).toEqual({ avisar: false, motivo: 'sin_factura_emitida' })
  })
  it('emitida sin devolución → no avisa', () => {
    expect(decidirAviso(JSON.stringify(EMITIDA), null, 0)).toEqual({ avisar: false, motivo: 'sin_devolucion' })
  })
  it('emitida con devolución → avisa por todo lo devuelto', () => {
    expect(decidirAviso(JSON.stringify(EMITIDA), null, 80000)).toEqual({ avisar: true, importeNuevo: 80000, yaAvisado: 0 })
  })
  it('nota ilegible se trata como no avisada', () => {
    expect(decidirAviso(JSON.stringify(EMITIDA), 'x', 5)).toEqual({ avisar: true, importeNuevo: 5, yaAvisado: 0 })
  })
})

describe('avisador de nota crédito', () => {
  it('reembolso total: escribe la marca pendiente_manual y avisa con pedido, factura, importe y fecha', async () => {
    const { cliente, escribirNotaCredito } = saleorFalso(pedido({ totalDevuelto: 120000 }))
    const log = logFalso()
    const r = await crearAvisadorNotaCredito({ saleor: cliente, ahora: () => AHORA }).avisar('T3JkZXI6MQ==', log)
    expect(r).toEqual({ status: 200, cuerpo: { notaCredito: 'avisada' } })
    expect(escribirNotaCredito).toHaveBeenCalledWith('T3JkZXI6MQ==', {
      estado: 'pendiente_manual',
      importeAvisado: 120000,
      moneda: 'COP',
      avisadoEn: '2026-12-15T15:00:00.000Z',
    })
    expect(log.warn).toHaveBeenCalledTimes(1)
    const [campos, mensaje] = log.warn.mock.calls[0]
    expect(campos).toEqual({
      numeroPedido: '1234',
      facturaSiigo: 'FV-1-123',
      importeDevuelto: 120000,
      totalDevuelto: 120000,
      moneda: 'COP',
      fecha: '2026-12-15',
    })
    expect(mensaje).toMatch(/revisión humana/)
  })

  it('reembolso parcial: avisa por el importe devuelto', async () => {
    const { cliente } = saleorFalso(pedido({ totalDevuelto: 30000 }))
    const log = logFalso()
    await crearAvisadorNotaCredito({ saleor: cliente, ahora: () => AHORA }).avisar('x', log)
    expect(log.warn.mock.calls[0][0]).toMatchObject({ importeDevuelto: 30000, totalDevuelto: 30000 })
  })

  it('devolución manual (transactionCreate + amountRefunded): mismo camino, Saleor ya la suma en totalRefunded', async () => {
    const { cliente } = saleorFalso(pedido({ totalDevuelto: 45000.5 }))
    const log = logFalso()
    const r = await crearAvisadorNotaCredito({ saleor: cliente, ahora: () => AHORA }).avisar('x', log)
    expect(r.cuerpo.notaCredito).toBe('avisada')
    expect(log.warn.mock.calls[0][0]).toMatchObject({ importeDevuelto: 45000.5 })
  })

  it('pedido sin factura emitida → sin aviso ni escritura', async () => {
    const { cliente, escribirNotaCredito } = saleorFalso(pedido({ marcaCruda: null }))
    const log = logFalso()
    const r = await crearAvisadorNotaCredito({ saleor: cliente }).avisar('x', log)
    expect(r).toEqual({ status: 200, cuerpo: { notaCredito: 'omitida', motivo: 'sin_factura_emitida' } })
    expect(escribirNotaCredito).not.toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('el aviso no se repite: una reentrega del mismo evento no avisa ni escribe de nuevo', async () => {
    const { cliente, escribirNotaCredito } = saleorFalso(pedido())
    const avisador = crearAvisadorNotaCredito({ saleor: cliente, ahora: () => AHORA })
    const log = logFalso()
    await avisador.avisar('x', log)
    const r2 = await avisador.avisar('x', log)
    expect(r2.cuerpo).toEqual({ notaCredito: 'omitida', motivo: 'ya_avisado' })
    expect(escribirNotaCredito).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('una devolución posterior vuelve a avisar, por la diferencia', async () => {
    const { cliente, devolver } = saleorFalso(pedido({ totalDevuelto: 30000 }))
    const avisador = crearAvisadorNotaCredito({ saleor: cliente, ahora: () => AHORA })
    const log = logFalso()
    await avisador.avisar('x', log)
    devolver(50000)
    await avisador.avisar('x', log)
    expect(log.warn).toHaveBeenCalledTimes(2)
    expect(log.warn.mock.calls[1][0]).toMatchObject({ importeDevuelto: 20000, totalDevuelto: 50000 })
  })

  it('si la marca ya está en `hecha` y no hay más devolución, no avisa', async () => {
    const hecha: MarcaNotaCredito = { estado: 'hecha', importeAvisado: 50000, moneda: 'COP', avisadoEn: '2026-12-10T00:00:00.000Z', hechaEn: '2026-12-11T00:00:00.000Z' }
    const { cliente } = saleorFalso(pedido({ notaCruda: JSON.stringify(hecha) }))
    const r = await crearAvisadorNotaCredito({ saleor: cliente }).avisar('x', logFalso())
    expect(r.cuerpo).toEqual({ notaCredito: 'omitida', motivo: 'ya_avisado' })
  })

  it('el aviso no lleva datos del comprador (solo los campos acordados)', async () => {
    const { cliente } = saleorFalso(pedido())
    const log = logFalso()
    await crearAvisadorNotaCredito({ saleor: cliente, ahora: () => AHORA }).avisar('x', log)
    expect(Object.keys(log.warn.mock.calls[0][0]).sort()).toEqual(
      ['facturaSiigo', 'fecha', 'importeDevuelto', 'moneda', 'numeroPedido', 'totalDevuelto'],
    )
  })

  it('fallo al leer → 503 sin escribir; fallo al escribir → 503 sin aviso', async () => {
    const lectura = saleorFalso(pedido())
    vi.mocked(lectura.cliente.leerPedidoDevolucion).mockRejectedValueOnce(new ErrorSaleor('red', 'caído'))
    expect((await crearAvisadorNotaCredito({ saleor: lectura.cliente }).avisar('x', logFalso())).status).toBe(503)
    expect(lectura.escribirNotaCredito).not.toHaveBeenCalled()

    const escritura = saleorFalso(pedido())
    escritura.escribirNotaCredito.mockRejectedValueOnce(new ErrorSaleor('mutacion', 'no', undefined, ['INVALID']))
    const log = logFalso()
    const r = await crearAvisadorNotaCredito({ saleor: escritura.cliente }).avisar('x', log)
    expect(r).toEqual({ status: 503, cuerpo: { notaCredito: 'fallo_saleor', motivo: 'escribir_marca' } })
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('pedido inexistente → omitida; entrega concurrente del mismo pedido → 503', async () => {
    expect((await crearAvisadorNotaCredito({ saleor: saleorFalso(null).cliente }).avisar('x', logFalso())).cuerpo.motivo).toBe('pedido_no_encontrado')

    const { cliente } = saleorFalso(pedido())
    let liberar!: () => void
    vi.mocked(cliente.leerPedidoDevolucion).mockImplementationOnce(() => new Promise((res) => (liberar = () => res(pedido()))))
    const avisador = crearAvisadorNotaCredito({ saleor: cliente })
    const primera = avisador.avisar('x', logFalso())
    const segunda = await avisador.avisar('x', logFalso())
    expect(segunda).toEqual({ status: 503, cuerpo: { notaCredito: 'fallo_saleor', motivo: 'webhook_concurrente' } })
    liberar()
    expect((await primera).status).toBe(200)
  })
})

describe('leerNota', () => {
  it('ausente, válida e ilegible', () => {
    expect(leerNota(null)).toEqual({ tipo: 'ausente' })
    expect(leerNota('no json')).toEqual({ tipo: 'ilegible' })
    expect(leerNota(JSON.stringify({ estado: 'otro', importeAvisado: 1, moneda: 'COP', avisadoEn: 'x' }))).toEqual({ tipo: 'ilegible' })
    const m: MarcaNotaCredito = { estado: 'pendiente_manual', importeAvisado: 1, moneda: 'COP', avisadoEn: 'x' }
    expect(leerNota(JSON.stringify(m))).toEqual({ tipo: 'valida', marca: m })
  })
  it('la clave es la acordada', () => {
    expect(CLAVE_NOTA_CREDITO).toBe('facturacion.siigo.nota_credito')
  })
})
