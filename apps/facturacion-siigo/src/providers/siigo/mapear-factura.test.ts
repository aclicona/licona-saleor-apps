import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ErrorDeMapeo,
  IDENTIFICACION_CONSUMIDOR_FINAL,
  fechaBogota,
  mapearFactura,
  type CodigoErrorMapeo,
  type ConfigCatalogo,
  type PedidoParaFacturar,
} from './mapear-factura.js'

function fixture(nombre: string): PedidoParaFacturar {
  return JSON.parse(readFileSync(new URL(`./fixtures/${nombre}.json`, import.meta.url), 'utf8')) as PedidoParaFacturar
}

const CATALOGO: ConfigCatalogo = {
  documentoId: 24446,
  vendedorId: 629,
  formaPagoId: 5636,
  impuestoIvaId: 13156,
  codigoEnvio: 'ENVIO',
  preciosIncluyenIva: true,
}
const SIN_IVA: ConfigCatalogo = { ...CATALOGO, preciosIncluyenIva: false }

// 2026-12-02 23:30 en Bogotá = 2026-12-03 04:30 UTC.
const NOCHE_BOGOTA = new Date('2026-12-03T04:30:00Z')

function errorDe(fn: () => unknown): ErrorDeMapeo {
  try {
    fn()
  } catch (e) {
    if (e instanceof ErrorDeMapeo) return e
    throw e
  }
  throw new Error('no lanzó')
}

const suma = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

describe('mapearFactura — pedido de consumidor final con envío', () => {
  const cuerpo = mapearFactura(fixture('pedido-consumidor-final'), CATALOGO, NOCHE_BOGOTA)

  it('cuerpo completo (precios con IVA incluido)', () => {
    expect(cuerpo).toEqual({
      document: { id: 24446 },
      date: '2026-12-02',
      customer: { identification: IDENTIFICACION_CONSUMIDOR_FINAL, branch_office: 0, person_type: 'Person' },
      seller: 629,
      observations: 'Pedido #1001',
      items: [
        { code: 'CAM-NEG-M', description: 'Camiseta negra M', quantity: 2, price: 59500, discount: 0, taxes: [{ id: 13156 }] },
        { code: 'ENVIO', description: 'Envío', quantity: 1, price: 11900, discount: 0, taxes: [{ id: 13156 }] },
      ],
      payments: [{ id: 5636, value: 130900, due_date: '2026-12-02' }],
    })
  })

  it('con preciosIncluyenIva=false usa el precio neto', () => {
    const neto = mapearFactura(fixture('pedido-consumidor-final'), SIN_IVA, NOCHE_BOGOTA)
    expect(neto.items.map((i) => i.price)).toEqual([50000, 10000])
    expect(neto.payments[0].value).toBe(130900)
  })
})

describe('mapearFactura — cliente con documento, descuento, exento y sin envío', () => {
  const cuerpo = mapearFactura(fixture('pedido-con-documento-y-descuento'), CATALOGO, NOCHE_BOGOTA)

  it('cliente identificado (NIT sin DV) con sucursal 0, sin person_type', () => {
    expect(cuerpo.customer).toEqual({ identification: '900123456', branch_office: 0 })
  })

  it('descuento como valor de la línea y sin ítem de envío', () => {
    expect(cuerpo.items).toEqual([
      { code: 'BOL-CUE-01', description: 'Bolso de cuero', quantity: 1, price: 238000, discount: 23800, taxes: [{ id: 13156 }] },
      { code: 'LIB-ARTE', description: 'Libro de arte (exento)', quantity: 3, price: 45000, discount: 0, taxes: [] },
    ])
  })

  it('el descuento va en la misma base que el precio', () => {
    const neto = mapearFactura(fixture('pedido-con-documento-y-descuento'), SIN_IVA, NOCHE_BOGOTA)
    expect(neto.items[0]).toMatchObject({ price: 200000, discount: 20000 })
  })
})

describe('redondeo COP', () => {
  it('los importes con centavos se redondean a pesos enteros', () => {
    const cuerpo = mapearFactura(fixture('pedido-centavos'), CATALOGO, NOCHE_BOGOTA)
    expect(cuerpo.items).toEqual([
      { code: 'TAZ-01', description: 'Taza', quantity: 3, price: 20000, discount: 3000, taxes: [{ id: 13156 }] },
      { code: 'ENVIO', description: 'Envío', quantity: 1, price: 8500, discount: 0, taxes: [{ id: 13156 }] },
    ])
    for (const i of cuerpo.items) {
      expect(Number.isInteger(i.price)).toBe(true)
      expect(Number.isInteger(i.discount)).toBe(true)
    }
    expect(cuerpo.payments[0].value).toBe(65500)
  })
})

describe('los pagos cuadran EXACTO con el total', () => {
  const generados: Array<[string, PedidoParaFacturar]> = [
    ['consumidor final', fixture('pedido-consumidor-final')],
    ['documento y descuento', fixture('pedido-con-documento-y-descuento')],
    ['centavos', fixture('pedido-centavos')],
  ]
  // Pedidos sintéticos: precios en pesos, descuentos y envíos variados.
  for (let n = 1; n <= 12; n++) {
    const precio = 10_000 * n + 990
    const cantidad = (n % 4) + 1
    const descuento = n % 3 === 0 ? 1_500 * n : 0
    const envio = n % 2 === 0 ? 0 : 7_000 + 100 * n
    generados.push([
      `sintético ${n}`,
      {
        number: String(2000 + n),
        moneda: 'COP',
        lineas: [
          {
            sku: `SKU-${n}`,
            nombre: `Producto ${n}`,
            cantidad,
            precioUnitario: { bruto: precio, neto: precio / 1.19 },
            descuento: { bruto: descuento, neto: descuento / 1.19 },
          },
          { sku: `SKU-X-${n}`, nombre: 'Exento', cantidad: 1, precioUnitario: { bruto: 3_000, neto: 3_000 } },
        ],
        envio: { bruto: envio, neto: envio / 1.19 },
        total: precio * cantidad - descuento + 3_000 + envio,
      },
    ])
  }

  it.each(generados)('%s', (_t, pedido) => {
    const cuerpo = mapearFactura(pedido, CATALOGO, NOCHE_BOGOTA)
    const pagos = suma(cuerpo.payments.map((p) => p.value))
    expect(pagos).toBe(Math.round(pedido.total))
    // Con precios con IVA incluido, el bruto de los ítems es lo que suma la factura.
    const items = suma(cuerpo.items.map((i) => i.price * i.quantity - i.discount))
    expect(items).toBe(pagos)
  })
})

describe('errores tipados', () => {
  const base = fixture('pedido-consumidor-final')

  it.each<[string, PedidoParaFacturar, CodigoErrorMapeo]>([
    ['moneda USD', { ...base, moneda: 'USD' }, 'moneda_no_soportada'],
    ['sin líneas', { ...base, lineas: [], total: 11900 }, 'pedido_sin_lineas'],
    ['SKU nulo', { ...base, lineas: [{ ...base.lineas[0], sku: null }] }, 'sku_ausente'],
    ['SKU vacío', { ...base, lineas: [{ ...base.lineas[0], sku: '  ' }] }, 'sku_ausente'],
    ['cantidad 0', { ...base, lineas: [{ ...base.lineas[0], cantidad: 0 }] }, 'cantidad_invalida'],
    ['cantidad fraccionaria', { ...base, lineas: [{ ...base.lineas[0], cantidad: 1.5 }] }, 'cantidad_invalida'],
    ['precio negativo', { ...base, lineas: [{ ...base.lineas[0], precioUnitario: { bruto: -1, neto: -1 } }] }, 'importe_invalido'],
    ['neto mayor que bruto', { ...base, lineas: [{ ...base.lineas[0], precioUnitario: { bruto: 100, neto: 200 } }] }, 'importe_invalido'],
    ['precio NaN', { ...base, lineas: [{ ...base.lineas[0], precioUnitario: { bruto: NaN, neto: 1 } }] }, 'importe_invalido'],
    ['envío negativo', { ...base, envio: { bruto: -5, neto: -5 } }, 'importe_invalido'],
    ['total infinito', { ...base, total: Infinity }, 'importe_invalido'],
    ['total que no cuadra', { ...base, total: 130901 }, 'totales_no_cuadran'],
  ])('%s → %s', (_t, pedido, codigo) => {
    expect(errorDe(() => mapearFactura(pedido, CATALOGO, NOCHE_BOGOTA)).codigo).toBe(codigo)
  })

  it('un SKU ausente nunca se sustituye por un código genérico', () => {
    const pedido = { ...base, lineas: [base.lineas[0], { ...base.lineas[0], sku: null }] }
    const e = errorDe(() => mapearFactura(pedido, CATALOGO, NOCHE_BOGOTA))
    expect(e.codigo).toBe('sku_ausente')
    expect(e.detalle).toContain('línea 2')
  })

  it('el detalle del error no lleva el documento del cliente', () => {
    const pedido = { ...fixture('pedido-con-documento-y-descuento'), total: 1 }
    const e = errorDe(() => mapearFactura(pedido, CATALOGO, NOCHE_BOGOTA))
    expect(e.message).not.toContain('1020304050')
  })
})

describe('fechaBogota', () => {
  it.each([
    ['2026-12-03T04:59:59Z', '2026-12-02'],
    ['2026-12-03T05:00:00Z', '2026-12-03'],
    ['2026-01-01T03:00:00Z', '2025-12-31'],
  ])('%s → %s', (iso, dia) => {
    expect(fechaBogota(new Date(iso))).toBe(dia)
  })
})

describe('mapearFactura — documento del cliente (B-3204)', () => {
  const conCliente = (documentoCrudo: string | null): PedidoParaFacturar => ({
    ...fixture('pedido-consumidor-final'),
    cliente: documentoCrudo === null ? null : { documentoCrudo },
  })
  const j = (o: unknown) => JSON.stringify(o)

  it('sin documento o con crudo vacío: consumidor final idéntico al de siempre', () => {
    const esperado = mapearFactura(fixture('pedido-consumidor-final'), CATALOGO, NOCHE_BOGOTA)
    expect(mapearFactura(conCliente(null), CATALOGO, NOCHE_BOGOTA)).toEqual(esperado)
    expect(mapearFactura(conCliente('  '), CATALOGO, NOCHE_BOGOTA)).toEqual(esperado)
    expect(esperado.customer).toEqual({ identification: IDENTIFICACION_CONSUMIDOR_FINAL, branch_office: 0, person_type: 'Person' })
  })

  it('CC válida: identification con el número', () => {
    const c = mapearFactura(conCliente(j({ tipo: 'CC', numero: '1020304050' })), CATALOGO, NOCHE_BOGOTA)
    expect(c.customer).toEqual({ identification: '1020304050', branch_office: 0 })
  })

  it('NIT válido: la base sin DV', () => {
    const c = mapearFactura(conCliente(j({ tipo: 'NIT', numero: '900123456', dv: '8' })), CATALOGO, NOCHE_BOGOTA)
    expect(c.customer).toEqual({ identification: '900123456', branch_office: 0 })
  })

  it('NIT con DV inválido: documento_invalido sin el número en el mensaje', () => {
    const e = errorDe(() => mapearFactura(conCliente(j({ tipo: 'NIT', numero: '900123456', dv: '1' })), CATALOGO, NOCHE_BOGOTA))
    expect(e.codigo).toBe('documento_invalido' satisfies CodigoErrorMapeo)
    expect(e.message).not.toContain('900123456')
    expect(e.detalle).not.toContain('900123456')
  })

  it('ilegible: documento_invalido', () => {
    expect(errorDe(() => mapearFactura(conCliente('no es json'), CATALOGO, NOCHE_BOGOTA)).codigo).toBe('documento_invalido')
  })
})
