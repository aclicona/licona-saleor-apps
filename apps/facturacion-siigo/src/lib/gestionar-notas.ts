import { parseArgs } from 'node:util'
import { leerNota, marcarHecha } from './nota-credito.js'
import type { ClienteSaleorNotaCredito } from './saleor-client.js'

/**
 * Lógica del CLI `notas-credito` (B-3205): listar las notas crédito que Andrés debe
 * hacer en Siigo y marcar una como hecha. Sin argumentos lista (no cambia nada);
 * `--hecha <pedido>` la marca. Nada de datos del comprador: número de pedido, importe, fecha.
 */

export const VENTANA_POR_DEFECTO_DIAS = 90
const DIA_MS = 24 * 60 * 60 * 1000

export interface OpcionesNotas {
  desde: Date
  /** Número de pedido a marcar como hecho; `null` = solo listar. */
  hecha: number | null
}

export interface DependenciasNotas {
  saleor: ClienteSaleorNotaCredito
  ahora?: () => Date
}

/** Argumentos del CLI. Lanza con un mensaje claro ante cualquier valor inválido. */
export function parsearArgumentosNotas(argv: string[], ahora: Date): OpcionesNotas {
  const { values } = parseArgs({
    args: argv,
    options: { hecha: { type: 'string' }, desde: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  })
  let hecha: number | null = null
  if (values.hecha !== undefined) {
    const n = values.hecha.replace(/^#/, '')
    if (!/^[1-9]\d*$/.test(n)) throw new Error('--hecha debe ser un número de pedido')
    hecha = Number(n)
  }
  let desde = new Date(ahora.getTime() - VENTANA_POR_DEFECTO_DIAS * DIA_MS)
  if (values.desde) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.desde) || Number.isNaN(Date.parse(values.desde))) {
      throw new Error('--desde debe ser una fecha yyyy-MM-dd')
    }
    desde = new Date(`${values.desde}T00:00:00Z`)
  }
  return { desde, hecha }
}

/** Líneas del informe de pendientes (marca `pendiente_manual`). */
export async function listarPendientes(deps: DependenciasNotas, desde: Date): Promise<string[]> {
  const pedidos = await deps.saleor.listarPedidosConNota(desde)
  const lineas: string[] = []
  for (const p of pedidos) {
    const nota = leerNota(p.notaCruda)
    if (nota.tipo === 'ilegible') lineas.push(`#${p.numero} marca de nota crédito ilegible: revisar a mano`)
    else if (nota.tipo === 'valida' && nota.marca.estado === 'pendiente_manual') {
      const m = nota.marca
      lineas.push(`#${p.numero} nota crédito PENDIENTE: total devuelto ${m.importeAvisado} ${m.moneda}, avisado ${m.avisadoEn.slice(0, 10)}`)
    }
  }
  if (lineas.length === 0) return ['Sin notas crédito pendientes.']
  lineas.push(`${lineas.length} pendiente(s). Hazlas en Siigo y marca cada una con --hecha <pedido>.`)
  return lineas
}

/** Marca como hecha la nota del pedido `numero`. Devuelve el texto para la terminal. */
export async function marcarNotaHecha(deps: DependenciasNotas, numero: number): Promise<{ ok: boolean; texto: string }> {
  const ahora = (deps.ahora ?? (() => new Date()))()
  const pedido = await deps.saleor.buscarPedidoPorNumero(numero)
  if (!pedido) return { ok: false, texto: `Pedido #${numero}: no existe.` }
  const nota = leerNota(pedido.notaCruda)
  if (nota.tipo !== 'valida') return { ok: false, texto: `Pedido #${numero}: no tiene aviso de nota crédito legible; no se tocó.` }
  if (nota.marca.estado === 'hecha') return { ok: true, texto: `Pedido #${numero}: ya estaba marcada como hecha.` }
  await deps.saleor.escribirNotaCredito(pedido.id, marcarHecha(nota.marca, ahora))
  return { ok: true, texto: `Pedido #${numero}: nota crédito marcada como hecha.` }
}
