import { leerDocumentoCliente } from '../../lib/documento-cliente.js'

/**
 * Pedido de Saleor → cuerpo de `POST /v1/invoices` de Siigo (B-440, parte 1).
 *
 * Función PURA: no hace red, no lee el entorno, no loguea. Recibe un tipo mínimo
 * propio del pedido (lo construirá la parte 3 a partir de la query a Saleor) y la
 * configuración de catálogo de la cuenta de Siigo, y devuelve el cuerpo o lanza
 * `ErrorDeMapeo` con un código explícito.
 *
 * ⚠️ CAMPOS DE SIIGO NO VERIFICADOS CONTRA SU DOCUMENTACIÓN OFICIAL.
 * La forma del cuerpo (`document.id`, `date`, `customer.identification`,
 * `customer.branch_office`, `seller`, `observations`, `items[].code/description/
 * quantity/price/discount/taxes[].id`, `payments[].id/value/due_date`) sale de
 * ejemplos públicos de la API de Siigo, no de una prueba contra su API. Antes de
 * la parte 3 hay que validarlo en el sandbox/cuenta real. Dudas abiertas:
 *
 *  1. `items[].price`: ¿precio unitario ANTES o DESPUÉS de IVA? Depende de cómo
 *     esté configurado el producto en Siigo («precio incluye IVA»). Por eso se
 *     parametriza con `preciosIncluyenIva` (sin valor por defecto, a propósito:
 *     quien active la facturación debe decidirlo).
 *  2. `items[].discount`: se envía como VALOR total del descuento de la línea, en
 *     la misma base que `price`. Siigo podría esperar un porcentaje.
 *  3. Una sola tasa de IVA (`impuestoIvaId`): una línea lleva impuesto si su
 *     precio bruto supera al neto; productos con tasa distinta (5 %) no se modelan.
 *  4. Consumidor final: identificación `222222222222`, persona natural. El cliente
 *     tiene que existir en la cuenta de Siigo; si el campo `person_type` sobra en
 *     el cuerpo de la factura, se quita en la parte 3.
 *  5. «Factura a nombre de» (B-3204). Verificado en la doc de Siigo
 *     (developers.siigo.com/docs/siigoapi/invoice/1-create-invoice/ y
 *     /customer/1-create-customer/): `customer.identification` es obligatorio y
 *     «debe existir y estar activo en Siigo Nube»; `branch_office` es opcional (0).
 *     Crear el cliente desde la factura exige person_type, id_type, name, address
 *     con códigos DANE, fiscal_responsibilities y contacts: datos que no tenemos,
 *     así que NO se crea (sería a ciegas): si el cliente no existe, Siigo rechaza
 *     y la factura queda en `error`; no se factura a consumidor final a escondidas.
 *     SIN MEDIR contra la API real: que el NIT vaya SIN dígito de verificación en
 *     `identification` (Siigo guarda `check_digit` aparte; se asume base sin DV) y
 *     el código exacto de error cuando el cliente no existe.
 *
 * Redondeo: COP no usa decimales en la factura. Cada importe (precio unitario,
 * descuento de línea, envío, total) se redondea a pesos enteros con `Math.round`
 * (mitad hacia arriba; los importes nunca son negativos). Para que la factura no
 * difiera del cobro, se comprueba que la suma BRUTA de las líneas redondeadas más
 * el envío coincide EXACTAMENTE con el total redondeado; si no, `totales_no_cuadran`
 * (no se emite una factura que no cuadra con lo pagado). El único pago lleva el
 * total del pedido, así que `payments` suma exactamente el total.
 */

export const MONEDA_SOPORTADA = 'COP'
export const ZONA_HORARIA = 'America/Bogota'
/** Identificación genérica de «consumidor final» en la facturación electrónica colombiana. */
export const IDENTIFICACION_CONSUMIDOR_FINAL = '222222222222'
export const DESCRIPCION_ENVIO = 'Envío'

export interface ImporteBrutoNeto {
  /** Con impuestos. */
  bruto: number
  /** Sin impuestos. */
  neto: number
}

/** Línea del pedido. Precios unitarios ANTES de descuento. */
export interface LineaPedido {
  sku: string | null
  nombre: string
  cantidad: number
  precioUnitario: ImporteBrutoNeto
  /** Descuento total de la línea (no unitario). Ausente = 0. */
  descuento?: ImporteBrutoNeto
}

/** Tipo mínimo del pedido de Saleor que necesita la factura. */
export interface PedidoParaFacturar {
  number: string
  moneda: string
  lineas: LineaPedido[]
  envio: ImporteBrutoNeto
  /** Total cobrado (bruto). */
  total: number
  /** `documentoCrudo`: JSON de `facturacion.documento` tal cual lo guardó el checkout. */
  cliente?: { documentoCrudo: string } | null
}

export interface ConfigCatalogo {
  documentoId: number
  vendedorId: number
  formaPagoId: number
  impuestoIvaId: number
  codigoEnvio: string
  /** Duda abierta nº 1: si `items[].price` va con IVA incluido. */
  preciosIncluyenIva: boolean
}

export interface ItemFactura {
  code: string
  description: string
  quantity: number
  price: number
  discount: number
  taxes: Array<{ id: number }>
}

export type ClienteFactura =
  | { identification: typeof IDENTIFICACION_CONSUMIDOR_FINAL; branch_office: 0; person_type: 'Person' }
  | { identification: string; branch_office: 0 }

export interface CuerpoFacturaSiigo {
  document: { id: number }
  date: string
  customer: ClienteFactura
  seller: number
  observations: string
  items: ItemFactura[]
  payments: Array<{ id: number; value: number; due_date: string }>
  /**
   * Timbrado ante la DIAN y envío por correo al crear (parte 3). `mapearFactura`
   * no los pone: los añade el orquestador según `SIIGO_ENVIAR_DIAN`.
   */
  stamp?: { send: boolean }
  mail?: { send: boolean }
}

export type CodigoErrorMapeo =
  | 'moneda_no_soportada'
  | 'pedido_sin_lineas'
  | 'sku_ausente'
  | 'cantidad_invalida'
  | 'importe_invalido'
  | 'totales_no_cuadran'
  | 'documento_invalido'

/**
 * Error tipado del mapeo. `detalle` no lleva datos personales: índice de línea,
 * SKU o importes, nunca nombre ni documento del cliente.
 */
export class ErrorDeMapeo extends Error {
  constructor(
    public readonly codigo: CodigoErrorMapeo,
    public readonly detalle: string,
  ) {
    super(`${codigo}: ${detalle}`)
    this.name = 'ErrorDeMapeo'
  }
}

/** Pesos enteros. */
export function redondearCop(valor: number): number {
  return Math.round(valor)
}

/** Fecha civil (YYYY-MM-DD) del instante dado en America/Bogota. */
export function fechaBogota(instante: Date): string {
  // `en-CA` formatea como YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instante)
}

function importeValido(v: number): boolean {
  return Number.isFinite(v) && v >= 0
}

function validarImporte(i: ImporteBrutoNeto, donde: string): void {
  if (!importeValido(i.bruto) || !importeValido(i.neto) || i.neto > i.bruto) {
    throw new ErrorDeMapeo('importe_invalido', `${donde}: importe negativo, no finito o neto mayor que bruto`)
  }
}

function clienteDe(pedido: PedidoParaFacturar): ClienteFactura {
  const crudo = pedido.cliente?.documentoCrudo?.trim()
  if (!crudo) {
    return { identification: IDENTIFICACION_CONSUMIDOR_FINAL, branch_office: 0, person_type: 'Person' }
  }
  const documento = leerDocumentoCliente(crudo)
  // El detalle NUNCA lleva el valor: es un dato personal.
  if (!documento) throw new ErrorDeMapeo('documento_invalido', 'facturacion.documento ilegible o inválido')
  // NIT: base sin dígito de verificación (supuesto sin medir, ver cabecera nº 5).
  return { identification: documento.numero, branch_office: 0 }
}

function base(i: ImporteBrutoNeto, preciosIncluyenIva: boolean): number {
  return preciosIncluyenIva ? i.bruto : i.neto
}

function impuestos(i: ImporteBrutoNeto, catalogo: ConfigCatalogo): Array<{ id: number }> {
  return i.bruto > i.neto ? [{ id: catalogo.impuestoIvaId }] : []
}

function itemDeLinea(linea: LineaPedido, indice: number, catalogo: ConfigCatalogo): ItemFactura {
  const sku = linea.sku?.trim()
  // NUNCA un código genérico: facturar con un código que no es el producto
  // descuadra el inventario de Siigo y el reporte a la DIAN.
  if (!sku) throw new ErrorDeMapeo('sku_ausente', `línea ${indice + 1} sin SKU`)
  if (!Number.isInteger(linea.cantidad) || linea.cantidad <= 0) {
    throw new ErrorDeMapeo('cantidad_invalida', `línea ${indice + 1} (SKU ${sku})`)
  }
  validarImporte(linea.precioUnitario, `línea ${indice + 1} (SKU ${sku}) precio`)
  const descuento = linea.descuento ?? { bruto: 0, neto: 0 }
  validarImporte(descuento, `línea ${indice + 1} (SKU ${sku}) descuento`)
  return {
    code: sku,
    description: linea.nombre,
    quantity: linea.cantidad,
    price: redondearCop(base(linea.precioUnitario, catalogo.preciosIncluyenIva)),
    discount: redondearCop(base(descuento, catalogo.preciosIncluyenIva)),
    taxes: impuestos(linea.precioUnitario, catalogo),
  }
}

/** Total bruto de una línea con los mismos redondeos que van a la factura. */
function brutoLinea(linea: LineaPedido): number {
  const descuento = linea.descuento?.bruto ?? 0
  return redondearCop(linea.precioUnitario.bruto) * linea.cantidad - redondearCop(descuento)
}

/**
 * Construye el cuerpo de `POST /v1/invoices`.
 * @param fecha instante de emisión (la fecha civil se calcula en America/Bogota).
 * @throws ErrorDeMapeo
 */
export function mapearFactura(
  pedido: PedidoParaFacturar,
  catalogo: ConfigCatalogo,
  fecha: Date,
): CuerpoFacturaSiigo {
  if (pedido.moneda !== MONEDA_SOPORTADA) {
    throw new ErrorDeMapeo('moneda_no_soportada', `moneda ${pedido.moneda}; solo ${MONEDA_SOPORTADA}`)
  }
  if (pedido.lineas.length === 0) throw new ErrorDeMapeo('pedido_sin_lineas', `pedido #${pedido.number}`)
  validarImporte(pedido.envio, 'envío')
  if (!importeValido(pedido.total)) throw new ErrorDeMapeo('importe_invalido', 'total negativo o no finito')

  const items = pedido.lineas.map((l, i) => itemDeLinea(l, i, catalogo))
  const envio = redondearCop(pedido.envio.bruto)
  if (envio > 0) {
    items.push({
      code: catalogo.codigoEnvio,
      description: DESCRIPCION_ENVIO,
      quantity: 1,
      price: redondearCop(base(pedido.envio, catalogo.preciosIncluyenIva)),
      discount: 0,
      taxes: impuestos(pedido.envio, catalogo),
    })
  }

  const total = redondearCop(pedido.total)
  const sumaBruta = pedido.lineas.reduce((s, l) => s + brutoLinea(l), 0) + envio
  if (sumaBruta !== total) {
    throw new ErrorDeMapeo('totales_no_cuadran', `líneas + envío = ${sumaBruta}, total del pedido = ${total}`)
  }

  const dia = fechaBogota(fecha)
  return {
    document: { id: catalogo.documentoId },
    date: dia,
    customer: clienteDe(pedido),
    seller: catalogo.vendedorId,
    observations: `Pedido #${pedido.number}`,
    items,
    payments: [{ id: catalogo.formaPagoId, value: total, due_date: dia }],
  }
}
