import { CODIGO_IMPORTE_INCONSISTENTE } from './saleor-errors.js'
import { ttlBloqueoMs } from './guardia-segundo-cobro.js'
import { referenciaParaWompi } from './referencia.js'
import { esReferenciaFallida } from './referencia-reembolso.js'
import type { LogConciliacion, ReportadorSaleor, VentanaConsulta } from './conciliacion.js'
import type { TransaccionConAccionRequerida, TransaccionesConAccionRequerida } from './saleor-client.js'
import type { WompiTransaction } from './wompi-client.js'

/**
 * Cierre de transacciones huérfanas sin cobro en Wompi (B-2804).
 *
 * Desde B-2618, `transaction-process` sin `pspReference` busca por referencia en Wompi y, si no encuentra nada,
 * responde `CHARGE_ACTION_REQUIRED` sin psp. Si Wompi nunca creó la transacción, ni su aviso ni la conciliación
 * Wompi→Saleor la ven, y la orden queda pendiente para siempre. Este paso recorre Saleor→Wompi y la cierra con
 * `CHARGE_FAILURE` SOLO con prueba (todas a la vez):
 *  - la creó esta App, no hay `pspReference` ni en ella ni en ningún evento, tiene algún `CHARGE_ACTION_REQUIRED`
 *    y ningún `CHARGE_SUCCESS`, y sus importes cobrado, autorizado y pendiente de cobro valen 0;
 *  - su evento más reciente tiene al menos `ttlBloqueoMs()` (el TTL de la guardia de segundo cobro);
 *  - Wompi responde sin error, con `data` array y sin ninguna transacción para su referencia (en los dos formatos de
 *    `referenciaParaWompi`, por si `WOMPI_REFERENCIA_CODIFICADA` cambió desde que se creó).
 * Si Wompi falla → `sinComprobar`; si hay rastro → `conRastro` (lo resuelve el aviso, la conciliación o una persona).
 *
 * El cierre lleva `pspReference` sintético estable `sin-cobro:<referencia>` y un mensaje fijo (B-1061: nunca texto
 * de error). Idempotencia: tras el cierre la transacción tiene un evento con psp y deja de ser candidata; un
 * duplicado concurrente da `alreadyProcessed`. NUNCA lanza; va en serie y cierra como mucho
 * `MAX_CIERRES_POR_CORRIDA` por corrida.
 */

export const MENSAJE_SIN_COBRO = 'Wompi no registró ningún cobro para esta transacción'
export const PREFIJO_PSP_SIN_COBRO = 'sin-cobro:'
export const MAX_CIERRES_POR_CORRIDA = 20

export interface LectorHuerfanasSaleor {
  /** Lanza si falla el transporte. */
  listarTransaccionesConAccionRequerida(params: {
    desde: Date
    alLlegarAlTope?: () => void
  }): Promise<TransaccionesConAccionRequerida>
}

/**
 * El cliente de Wompi llamado DIRECTO (`buscarPorReferencia` no distingue «vacío» de «falló») y en su variante
 * ESTRICTA: lanza si la respuesta no trae `data` array o trae filas de otra referencia, para que solo un vacío
 * afirmativo de Wompi cuente como «sin cobro».
 */
export interface ConsultorWompiReferencia {
  findTransactionsByReferenceEstricta(reference: string): Promise<WompiTransaction[]>
}

export interface ResultadoHuerfanas {
  candidatas: number
  cerradas: number
  /** Saleor ya las tenía cerradas (`alreadyProcessed`). */
  yaCerradas: number
  /** Wompi tiene alguna transacción con esa referencia: no se cierra. */
  conRastro: number
  /** La búsqueda en Wompi falló: no se cierra; la próxima corrida reintenta. */
  sinComprobar: number
  errores: number
  /** La consulta a Saleor falló: no se revisó nada. */
  errorApi: boolean
}

const esDeLaApp = (autor: TransaccionConAccionRequerida['createdBy'], appId: string) => autor?.id === appId

/** Instante del evento más reciente (o de la transacción, si no tuviera eventos). */
function ultimaActividad(t: TransaccionConAccionRequerida): number {
  return Math.max(Date.parse(t.createdAt), ...t.events.map((e) => Date.parse(e.createdAt)))
}

/**
 * ¿El evento trae un id de Wompi? La referencia sintética de un REFUND/CANCEL_FAILURE (`…:reembolso-fallido:<uuid>`,
 * `sin-psp:…`) no lo es: la App la inventa para que Saleor no deduplique el fallo (B-2863), así que no es rastro de
 * cobro (B-2879).
 */
function conPspDeWompi(e: { pspReference: string | null }): boolean {
  const psp = e.pspReference
  return psp ? !esReferenciaFallida(psp) : false
}

/** Huérfanas sin rastro de cobro que superaron el TTL. Sin `appId` conocido no hay ninguna. */
export function seleccionarHuerfanas(
  transacciones: readonly TransaccionConAccionRequerida[],
  { appId, ahora, ttlMs }: { appId: string | undefined; ahora: Date; ttlMs: number },
): TransaccionConAccionRequerida[] {
  if (!appId) return []
  return transacciones.filter(
    (t) =>
      esDeLaApp(t.createdBy, appId) &&
      !t.pspReference &&
      t.chargedAmount === 0 &&
      t.authorizedAmount === 0 &&
      t.chargePendingAmount === 0 &&
      t.events.every((e) => !conPspDeWompi(e) && e.type !== 'CHARGE_SUCCESS') &&
      t.events.some((e) => e.type === 'CHARGE_ACTION_REQUIRED') &&
      ahora.getTime() - ultimaActividad(t) >= ttlMs,
  )
}

/** La referencia actual y la del otro formato (crudo / base64url), sin repetir. */
function referenciasPosibles(transactionId: string): { actual: string; todas: string[] } {
  const actual = referenciaParaWompi(transactionId)
  const codificada = referenciaParaWompi(transactionId, { WOMPI_REFERENCIA_CODIFICADA: 'true' })
  return { actual, todas: [...new Set([actual, transactionId, codificada])] }
}

/** Importe del último `CHARGE_ACTION_REQUIRED`. */
function importeAccionRequerida(t: TransaccionConAccionRequerida): number {
  const ultimo = t.events
    .filter((e) => e.type === 'CHARGE_ACTION_REQUIRED')
    .reduce((a, b) => (Date.parse(b.createdAt) >= Date.parse(a.createdAt) ? b : a))
  return ultimo.amount
}

type Comprobacion = { tipo: 'sin-cobro' } | { tipo: 'con-rastro'; coincidencias: WompiTransaction[] } | { tipo: 'fallo'; error: unknown }

async function comprobarEnWompi(wompi: ConsultorWompiReferencia, referencias: string[]): Promise<Comprobacion> {
  const coincidencias: WompiTransaction[] = []
  for (const reference of referencias) {
    try {
      coincidencias.push(...(await wompi.findTransactionsByReferenceEstricta(reference)))
    } catch (error) {
      return { tipo: 'fallo', error }
    }
  }
  return coincidencias.length === 0 ? { tipo: 'sin-cobro' } : { tipo: 'con-rastro', coincidencias }
}

async function cerrarHuerfana(
  t: TransaccionConAccionRequerida,
  deps: { wompi: ConsultorWompiReferencia; saleor: ReportadorSaleor; log: LogConciliacion; r: ResultadoHuerfanas },
): Promise<void> {
  const { wompi, saleor, log, r } = deps
  const { actual, todas } = referenciasPosibles(t.id)
  const importeCop = importeAccionRequerida(t)
  const campos = { transactionId: t.id, referencia: actual, importeCop }

  const comprobacion = await comprobarEnWompi(wompi, todas)
  if (comprobacion.tipo === 'fallo') {
    r.sinComprobar++
    log.error({ ...campos, error: comprobacion.error }, 'Huérfanas: no se pudo consultar Wompi; no se cierra. La próxima corrida reintenta')
    return
  }
  if (comprobacion.tipo === 'con-rastro') {
    r.conRastro++
    const { coincidencias } = comprobacion
    const rastro = { ...campos, coincidencias: coincidencias.length, pspReferences: coincidencias.map((c) => c.id) }
    const unaConSuImporte = coincidencias.length === 1 && coincidencias[0].amount_in_cents === Math.round(importeCop * 100)
    if (unaConSuImporte) {
      log.warn(rastro, 'Huérfanas: Wompi sí tiene la transacción; no se cierra (la resuelve su aviso o la conciliación)')
    } else {
      log.error(rastro, 'Huérfanas: Wompi tiene varias transacciones o un importe distinto para esta referencia; no se cierra — requiere revisión humana')
    }
    return
  }

  const pspReference = `${PREFIJO_PSP_SIN_COBRO}${actual}`
  try {
    const res = await saleor.reportar({
      transactionId: t.id, type: 'CHARGE_FAILURE', amount: importeCop, pspReference, message: MENSAJE_SIN_COBRO,
    })
    if (res.errors.length > 0) {
      r.errores++
      const fatal = res.errors.some((e) => e.code === CODIGO_IMPORTE_INCONSISTENTE)
      const registrar = fatal ? log.fatal : log.error
      registrar.call(log, { ...campos, pspReference, errores: res.errors }, 'Huérfanas: Saleor rechazó el cierre. Permanente — requiere revisión humana')
    } else if (res.alreadyProcessed) {
      r.yaCerradas++
    } else {
      r.cerradas++
      log.warn({ ...campos, pspReference }, 'Huérfanas: se cerró con CHARGE_FAILURE una transacción sin cobro en Wompi pasado el TTL')
    }
  } catch (error) {
    r.errores++
    log.error({ ...campos, error }, 'Huérfanas: no se pudo reportar a Saleor; se sigue con las demás. La próxima corrida reintenta')
  }
}

export async function cerrarHuerfanasSinCobro(deps: {
  saleorLector: LectorHuerfanasSaleor
  wompi: ConsultorWompiReferencia
  saleor: ReportadorSaleor
  ventana: VentanaConsulta
  log: LogConciliacion
  ahora?: Date
  ttlMs?: number
}): Promise<ResultadoHuerfanas> {
  const { saleorLector, wompi, saleor, ventana, log } = deps
  const ahora = deps.ahora ?? new Date()
  const ttlMs = deps.ttlMs ?? ttlBloqueoMs()
  const r: ResultadoHuerfanas = { candidatas: 0, cerradas: 0, yaCerradas: 0, conRastro: 0, sinComprobar: 0, errores: 0, errorApi: false }

  let listado: TransaccionesConAccionRequerida
  try {
    listado = await saleorLector.listarTransaccionesConAccionRequerida({
      desde: ventana.desde,
      alLlegarAlTope: () => log.warn({}, 'Huérfanas: se alcanzó el tope de páginas; puede haber transacciones sin revisar'),
    })
  } catch (error) {
    r.errorApi = true
    log.error({ error }, 'Huérfanas: Saleor falló al listar; no se revisó nada. La próxima corrida reintenta')
    return r
  }

  if (!listado.appId && listado.transacciones.length > 0) {
    log.warn({ transacciones: listado.transacciones.length }, 'Huérfanas: Saleor no devolvió el id de esta App; no se cierra nada')
  }
  const huerfanas = seleccionarHuerfanas(listado.transacciones, { appId: listado.appId, ahora, ttlMs })
  r.candidatas = huerfanas.length
  if (huerfanas.length > MAX_CIERRES_POR_CORRIDA) {
    log.warn(
      { pendientes: huerfanas.length - MAX_CIERRES_POR_CORRIDA },
      'Huérfanas: más candidatas que el tope por corrida; el resto queda para la siguiente',
    )
  }
  for (const t of huerfanas.slice(0, MAX_CIERRES_POR_CORRIDA)) {
    await cerrarHuerfana(t, { wompi, saleor, log, r })
  }
  return r
}
