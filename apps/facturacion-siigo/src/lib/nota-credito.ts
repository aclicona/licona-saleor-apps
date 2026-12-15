import { CLAVE_NOTA_CREDITO, leerMarca } from './idempotencia.js'
import type { LoggerEmision } from './orquestar-emision.js'
import { ErrorSaleor, type ClienteSaleorNotaCredito } from './saleor-client.js'

/**
 * Aviso de nota crédito pendiente (B-3205, decisión de Andrés en B-2818 punto 5).
 *
 * Las notas crédito las hace Andrés a mano en Siigo; la tienda solo le avisa. Cuando
 * un pedido con la marca `facturacion.siigo` = `emitida` recibe una devolución
 * (ORDER_REFUNDED: lo dispara Saleor cada vez que sube el `refunded` de una
 * transacción, sea un REFUND_SUCCESS de Wompi/Mercado Pago o una devolución manual
 * con `transactionCreate`/`transactionUpdate` + `amountRefunded`), esta pieza:
 *
 *  1. escribe `privateMetadata["facturacion.siigo.nota_credito"]` con el importe ya
 *     avisado (`pendiente_manual`), para no repetir el aviso;
 *  2. deja el aviso en el log con el literal «revisión humana» (el canal que ya usa
 *     el resto del repo, B-1090), con número de pedido, factura de Siigo, importe y
 *     fecha, SIN datos del comprador.
 *
 * Una devolución posterior (el total devuelto supera lo ya avisado) vuelve a avisar,
 * por la diferencia: cada devolución es una nota crédito. Reentregas del mismo evento
 * no repiten el aviso. Andrés marca la nota como hecha con el CLI `notas-credito`.
 *
 * La marca se escribe ANTES del aviso: si la escritura falla se pide reintento (503)
 * y no hay aviso; prefiere repetir un aviso a perderlo.
 */

export { CLAVE_NOTA_CREDITO }

export const ESTADOS_NOTA = ['pendiente_manual', 'hecha'] as const
export type EstadoNota = (typeof ESTADOS_NOTA)[number]

export interface MarcaNotaCredito {
  estado: EstadoNota
  /** Total devuelto del pedido que ya está cubierto por un aviso (suma de todos los avisos). */
  importeAvisado: number
  moneda: string
  /** ISO-8601 del último aviso. */
  avisadoEn: string
  /** ISO-8601 de cuando Andrés la marcó como hecha. */
  hechaEn?: string
}

export type LecturaNota = { tipo: 'ausente' } | { tipo: 'valida'; marca: MarcaNotaCredito } | { tipo: 'ilegible' }

/** Parser tolerante: nunca lanza. */
export function leerNota(cruda: string | null | undefined): LecturaNota {
  if (cruda === null || cruda === undefined || cruda.trim() === '') return { tipo: 'ausente' }
  let d: unknown
  try {
    d = JSON.parse(cruda)
  } catch {
    return { tipo: 'ilegible' }
  }
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return { tipo: 'ilegible' }
  const r = d as Record<string, unknown>
  if (typeof r.estado !== 'string' || !(ESTADOS_NOTA as readonly string[]).includes(r.estado)) return { tipo: 'ilegible' }
  if (typeof r.importeAvisado !== 'number' || !Number.isFinite(r.importeAvisado) || r.importeAvisado < 0) return { tipo: 'ilegible' }
  if (typeof r.moneda !== 'string' || typeof r.avisadoEn !== 'string') return { tipo: 'ilegible' }
  if (r.hechaEn !== undefined && typeof r.hechaEn !== 'string') return { tipo: 'ilegible' }
  return {
    tipo: 'valida',
    marca: {
      estado: r.estado as EstadoNota,
      importeAvisado: r.importeAvisado,
      moneda: r.moneda,
      avisadoEn: r.avisadoEn,
      ...(r.hechaEn !== undefined ? { hechaEn: r.hechaEn } : {}),
    },
  }
}

export type MotivoSinAviso = 'sin_factura_emitida' | 'sin_devolucion' | 'ya_avisado'

export type DecisionAviso =
  | { avisar: false; motivo: MotivoSinAviso }
  | { avisar: true; importeNuevo: number; yaAvisado: number }

/** Ruido de coma flotante fuera: los importes de Saleor son `Float`. */
function redondear(v: number): number {
  return Math.round(v * 100) / 100
}

/** Pura: decide a partir de las marcas crudas y del total devuelto del pedido. */
export function decidirAviso(
  marcaFacturaCruda: string | null | undefined,
  notaCruda: string | null | undefined,
  totalDevuelto: number,
): DecisionAviso {
  const factura = leerMarca(marcaFacturaCruda)
  if (factura.tipo !== 'valida' || factura.marca.estado !== 'emitida') return { avisar: false, motivo: 'sin_factura_emitida' }
  const devuelto = redondear(totalDevuelto)
  if (!(devuelto > 0)) return { avisar: false, motivo: 'sin_devolucion' }
  const nota = leerNota(notaCruda)
  const yaAvisado = nota.tipo === 'valida' ? nota.marca.importeAvisado : 0
  if (devuelto <= yaAvisado) return { avisar: false, motivo: 'ya_avisado' }
  return { avisar: true, importeNuevo: redondear(devuelto - yaAvisado), yaAvisado }
}

export interface ResultadoAviso {
  status: 200 | 503
  cuerpo: { notaCredito: 'avisada' | 'omitida' | 'fallo_saleor'; motivo?: string }
}

export interface DependenciasAviso {
  saleor: ClienteSaleorNotaCredito
  ahora?: () => Date
}

export interface AvisadorNotaCredito {
  avisar(orderId: string, log: LoggerEmision): Promise<ResultadoAviso>
}

function camposError(err: unknown): object {
  if (err instanceof ErrorSaleor) return { tipo: err.tipo, status: err.status, codigos: err.codigos }
  return { tipo: 'inesperado', clase: err instanceof Error ? err.name : typeof err }
}

function fallo(motivo: string): ResultadoAviso {
  return { status: 503, cuerpo: { notaCredito: 'fallo_saleor', motivo } }
}

export function crearAvisadorNotaCredito(deps: DependenciasAviso): AvisadorNotaCredito {
  const ahora = deps.ahora ?? (() => new Date())
  /** Pedidos con un aviso en vuelo en ESTE proceso (misma salvedad de una sola réplica que la emisión). */
  const enVuelo = new Set<string>()

  async function sinCandado(orderId: string, log: LoggerEmision): Promise<ResultadoAviso> {
    let pedido
    try {
      pedido = await deps.saleor.leerPedidoDevolucion(orderId)
    } catch (err) {
      log.error({ paso: 'leer_pedido', ...camposError(err) }, 'Fallo leyendo el pedido devuelto en Saleor: se pide reintento')
      return fallo('leer_pedido')
    }
    if (!pedido) return { status: 200, cuerpo: { notaCredito: 'omitida', motivo: 'pedido_no_encontrado' } }

    const decision = decidirAviso(pedido.marcaCruda, pedido.notaCruda, pedido.totalDevuelto)
    if (!decision.avisar) {
      log.info({ numeroPedido: pedido.numero, motivo: decision.motivo }, 'Devolución sin aviso de nota crédito')
      return { status: 200, cuerpo: { notaCredito: 'omitida', motivo: decision.motivo } }
    }

    const instante = ahora()
    const marca: MarcaNotaCredito = {
      estado: 'pendiente_manual',
      importeAvisado: Math.round(pedido.totalDevuelto * 100) / 100,
      moneda: pedido.moneda,
      avisadoEn: instante.toISOString(),
    }
    try {
      await deps.saleor.escribirNotaCredito(orderId, marca)
    } catch (err) {
      log.error({ paso: 'escribir_marca', ...camposError(err) }, 'No se pudo escribir la marca de nota crédito: se pide reintento (aún sin aviso)')
      return fallo('escribir_marca')
    }

    const factura = leerMarca(pedido.marcaCruda)
    const facturaSiigo = factura.tipo === 'valida' ? (factura.marca.nombre ?? factura.marca.siigoId) : undefined
    log.warn(
      {
        numeroPedido: pedido.numero,
        facturaSiigo,
        importeDevuelto: decision.importeNuevo,
        totalDevuelto: marca.importeAvisado,
        moneda: marca.moneda,
        fecha: instante.toISOString().slice(0, 10),
      },
      'Nota crédito pendiente: pedido facturado con devolución; requiere revisión humana (hacerla a mano en Siigo y marcarla con `notas-credito --hecha <pedido>`)',
    )
    return { status: 200, cuerpo: { notaCredito: 'avisada' } }
  }

  return {
    async avisar(orderId, log) {
      if (enVuelo.has(orderId)) {
        log.warn({ motivo: 'webhook_concurrente' }, 'Otra entrega del mismo pedido sigue en vuelo: 503 para que Saleor reintente')
        return fallo('webhook_concurrente')
      }
      enVuelo.add(orderId)
      try {
        return await sinCandado(orderId, log)
      } finally {
        enVuelo.delete(orderId)
      }
    },
  }
}

/** Marca de «hecha» a partir de la marca vigente; conserva el importe avisado. */
export function marcarHecha(marca: MarcaNotaCredito, ahora: Date): MarcaNotaCredito {
  return { ...marca, estado: 'hecha', hechaEn: ahora.toISOString() }
}
