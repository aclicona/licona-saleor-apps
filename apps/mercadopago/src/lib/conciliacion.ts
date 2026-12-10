/**
 * Conciliación Saleor → Mercado Pago (B-430 parte 5, B-2822). Red de seguridad de las notificaciones (parte 4) y de
 * las respuestas asíncronas del reembolso. NO es una cola ni guarda estado: lee de Saleor lo que sigue abierto,
 * pregunta a Mercado Pago y reporta con `transactionEventReport`, cuya idempotencia es de Saleor (deduplica por
 * transacción + `pspReference` + tipo + importe).
 *
 * Dos pasos, independientes (uno que falle no impide el otro):
 *
 * **1. Cobros abiertos** — transacciones de ESTA App con algún `CHARGE_ACTION_REQUIRED` en la ventana, sin cobro
 * (`chargedAmount` 0, ningún `CHARGE_SUCCESS`) y sin cierre (`CHARGE_FAILURE`). Por cada una,
 * `GET /v1/payments/search?external_reference=…`:
 *
 * | Pagos | Acción |
 * |---|---|
 * | `approved` con el importe pedido y COP | `CHARGE_SUCCESS` (psp = id del pago; el más reciente si hay varios + revisión humana) |
 * | `approved` con otro importe o moneda | revisión humana, nada |
 * | `pending`/`in_process`/`authorized` | nada (un pago en efectivo queda pendiente días) |
 * | `in_mediation`/`charged_back`/`refunded`/desconocido, sin aprobado | revisión humana, nada |
 * | ninguno, o solo `rejected`/`cancelled`, y la preferencia venció | `CHARGE_FAILURE` (psp = preferencia o `sin-cobro:<ref>`) |
 * | ídem, preferencia aún vigente | nada |
 * | la búsqueda falla | nada (la próxima corrida reintenta); con más de una página, revisión humana |
 *
 * Sobre el mismo listado, antes de lo anterior (B-3071): dos o más transacciones cobradas (`chargedAmount` > 0 y
 * `CHARGE_SUCCESS`) del mismo pedido o carrito, al menos una de ESTA App → solo log de revisión humana (posible doble
 * cobro). No reporta nada ni consulta Mercado Pago.
 *
 * «Venció» = primer `CHARGE_ACTION_REQUIRED` (la respuesta de `transaction-initialize`, cuando se creó la preferencia
 * con `expiration_date_to` = ahora + `EXPIRACION_PREFERENCIA_MS`) + `MARGEN_CIERRE_MS`. El margen cubre un pago en
 * curso en el instante del vencimiento. Este es el cierre que el ruling de Fable dejó a la conciliación: `rejected` no
 * es final mientras la preferencia viva (el comprador reintenta sobre ella).
 *
 * **2. Reembolsos pendientes** — `REFUND_REQUEST` de ESTA App sin `REFUND_SUCCESS`/`REFUND_FAILURE` con el mismo psp
 * y con `refundPendingAmount` > 0 (los deja `transaction-refund` al responder asíncrono). Se consulta
 * `GET /v1/payments/{pago}/refunds`:
 *
 * - psp = id del reembolso: se busca en los reembolsos de los pagos cobrados de la transacción. `approved` →
 *   `REFUND_SUCCESS`; `rejected`/`cancelled` → `REFUND_FAILURE`; otro → espera; no aparece → revisión humana.
 * - psp = `<pago>:reembolso-sin-id:<clave>` (B-1071/B-1077 de wompi): se casa por importe y fecha con los reembolsos
 *   del pago que Saleor aún no conoce. Uno → su estado decide (como arriba). Varios, u otro sin-id abierto del mismo
 *   importe → revisión humana (nunca se adivina). Ninguno: dentro de `MARGEN_REEMBOLSO_MS` espera; pasado,
 *   `REFUND_FAILURE`: el reembolso no existe en Mercado Pago y el operador puede volver a pedirlo.
 *
 * El cierre lleva el MISMO psp e importe que el request (Saleor empareja por psp + familia; con otro importe responde
 * INCORRECT_DETAILS). Mensajes hacia Saleor fijos. Logs: ids, estados conocidos, importes y motivo; nunca el pago ni
 * el reembolso crudos (traen datos del pagador). NUNCA lanza; va en serie y procesa como mucho `MAX_POR_CORRIDA`
 * candidatas por paso.
 */

import { MONEDA_COP, pesosCopDesdeSaleor } from './money.js'
import { pagoDeReferenciaSinId } from './referencia-reembolso.js'
import { referenciaParaMercadoPago } from './referencia.js'
import { accionesParaResultado } from './respuestas.js'
import {
  CODIGO_IMPORTE_INCONSISTENTE,
  type ClienteSaleor,
  type EventoConFecha,
  type ListadoConciliacion,
  type ParamsReporte,
  type TransaccionConciliable,
} from './saleor-client.js'
import { PLAZO_GLOBAL_MS } from './plazo.js'
import { MercadoPagoBusquedaIncompleta, MercadoPagoHttpError, MercadoPagoRespuestaInvalida, MercadoPagoSinRespuesta } from '../mercadopago/error.js'
import { ESTADOS_PAGO } from '../mercadopago/estados.js'
import type { ClienteMercadoPago, PagoMercadoPago, ReembolsoMercadoPago } from '../mercadopago/tipos.js'
import { EXPIRACION_PREFERENCIA_MS } from '../webhooks/transaction-initialize.js'

/** Ventana de Saleor que se revisa: un pago en efectivo puede quedar pendiente días. */
export const VENTANA_CONCILIACION_MS = 7 * 24 * 60 * 60_000
/** Margen tras el vencimiento de la preferencia antes de cerrarla: cubre un pago en curso en ese instante. */
export const MARGEN_CIERRE_MS = 30 * 60_000
/** Cuánto se espera a que aparezca en Mercado Pago un reembolso sin id antes de darlo por no creado. */
export const MARGEN_REEMBOLSO_MS = 60 * 60_000
/** Holgura del casado por fecha: el request de Saleor y el reembolso de MP no nacen en el mismo instante. */
export const HOLGURA_CASADO_MS = 2 * 60_000
export const MAX_POR_CORRIDA = 20

export const PREFIJO_PSP_SIN_COBRO = 'sin-cobro:'
export const MENSAJE_COBRO_CONCILIADO = 'Mercado Pago: approved (conciliación)'
export const MENSAJE_PREFERENCIA_VENCIDA = 'Mercado Pago: la preferencia venció sin un pago aprobado'
export const MENSAJE_REEMBOLSO_CONFIRMADO = 'Mercado Pago: reembolso confirmado (approved)'
export const MENSAJE_REEMBOLSO_FALLIDO = 'Mercado Pago no aprobó el reembolso'
export const MENSAJE_REEMBOLSO_NO_REGISTRADO = 'Mercado Pago no registró el reembolso: no se movió dinero'

const EN_CURSO: ReadonlySet<string> = new Set(['pending', 'in_process', 'authorized'])
const SIN_COBRO: ReadonlySet<string> = new Set(['rejected', 'cancelled'])
const REEMBOLSO_FALLIDO: ReadonlySet<string> = new Set(['rejected', 'cancelled'])
const ESTADOS_REEMBOLSO: ReadonlySet<string> = new Set(['approved', 'in_process', 'rejected', 'cancelled', 'authorized'])
const ESTADOS_CONOCIDOS: ReadonlySet<string> = new Set(ESTADOS_PAGO)
const ID_NUMERICO = /^\d{1,30}$/

export interface LogConciliacion {
  info(obj: object, msg: string): void
  warn(obj: object, msg: string): void
  error(obj: object, msg: string): void
  fatal(obj: object, msg: string): void
}

/**
 * Memoria entre corridas, en el proceso (revisión de seguridad de la parte 5, M3). Solo optimiza: perderla al
 * reiniciar no cambia ninguna decisión. Por candidata: cuándo se revisó por última vez (las nunca revisadas y las
 * revisadas hace más van primero, así ninguna se queda sin turno detrás de las demás) y qué avisos de revisión humana
 * ya se emitieron (repetidos bajan a `warn` con `repetido: true`). Se poda lo que ya no aparece en el listado.
 */
export type MemoriaConciliacion = Map<string, { revisada: number; avisos: Set<string> }>

export function nuevaMemoriaConciliacion(): MemoriaConciliacion {
  return new Map()
}

export interface DependenciasConciliacion {
  mercadopago: Pick<ClienteMercadoPago, 'buscarPagosPorReferencia' | 'listarReembolsos'>
  saleor: Pick<ClienteSaleor, 'listarTransaccionesAbiertas' | 'listarTransaccionesConReembolso' | 'reportarEvento'>
  ahora: () => Date
  log: LogConciliacion
  /** Por defecto, una nueva en cada corrida (sin memoria: de la más vieja a la más nueva). */
  memoria?: MemoriaConciliacion
}

export interface ResultadoCobros {
  candidatas: number
  /** Pago aprobado que Saleor no tenía: una notificación se perdió. */
  recuperadas: number
  /** Preferencia vencida sin pago aprobado: `CHARGE_FAILURE`. */
  cerradas: number
  /** Saleor ya lo tenía (`alreadyProcessed`). */
  yaReportadas: number
  vigentes: number
  enCurso: number
  revisionHumana: number
  sinComprobar: number
  errores: number
  /** Carritos o pedidos con dos o más transacciones cobradas (B-3071). */
  doblesCobros: number
  /** Saleor falló al listar: no se revisó nada. */
  errorApi: boolean
}

export interface ResultadoReembolsos {
  candidatas: number
  cerradasExito: number
  cerradasFallo: number
  yaCerradas: number
  enEspera: number
  sinDecidir: number
  sinComprobar: number
  errores: number
  errorApi: boolean
}

export interface ResultadoConciliacion {
  cobros: ResultadoCobros
  reembolsos: ResultadoReembolsos
}

/** Estado apto para el log: uno documentado o la marca `desconocido` (nunca texto libre del tercero). */
const estadoSeguro = (s: unknown) => (typeof s === 'string' && (ESTADOS_CONOCIDOS.has(s) || ESTADOS_REEMBOLSO.has(s)) ? s : 'desconocido')

function resumenError(err: unknown): Record<string, unknown> {
  if (err instanceof MercadoPagoHttpError) return { tipo: err.name, status: err.status }
  if (err instanceof MercadoPagoSinRespuesta) return { tipo: err.name, abortada: err.abortada }
  return { tipo: err instanceof Error ? err.name : typeof err }
}

const deLaApp = (t: TransaccionConciliable, appId: string) => t.createdBy?.id === appId

/** Importe que Saleor pidió cobrar: el de los `CHARGE_REQUEST`, si es único. */
function solicitudDeCobro(t: TransaccionConciliable): EventoConFecha | undefined {
  const solicitudes = t.events.filter((e) => e.type === 'CHARGE_REQUEST')
  return new Set(solicitudes.map((e) => `${e.amount}|${e.currency}`)).size === 1 ? solicitudes[0] : undefined
}

function cuadra(pago: PagoMercadoPago, solicitud: EventoConFecha): boolean {
  try {
    return pago.currency_id === MONEDA_COP && pesosCopDesdeSaleor(solicitud.amount, solicitud.currency) === pago.transaction_amount
  } catch {
    return false
  }
}

/** Instante de creación de la preferencia: el primer `CHARGE_ACTION_REQUIRED` (o la transacción). */
function inicioPreferencia(t: TransaccionConciliable): number {
  const fechas = t.events.filter((e) => e.type === 'CHARGE_ACTION_REQUIRED').map((e) => Date.parse(e.createdAt))
  const validas = fechas.filter(Number.isFinite)
  return validas.length > 0 ? Math.min(...validas) : Date.parse(t.createdAt)
}

/** Reporta y clasifica el resultado. Devuelve `nuevo`, `ya` o `error`; nunca lanza. */
async function reportar(deps: DependenciasConciliacion, params: ParamsReporte, campos: Record<string, unknown>): Promise<'nuevo' | 'ya' | 'error'> {
  const { saleor, log } = deps
  try {
    const r = await saleor.reportarEvento(params)
    if (r.errors.length > 0) {
      const codigos = r.errors.map((e) => e.code)
      const fatal = codigos.includes(CODIGO_IMPORTE_INCONSISTENTE)
      ;(fatal ? log.fatal : log.error).call(log, { ...campos, tipoEvento: params.type, codigos, revisionHumana: true }, 'Conciliación: Saleor rechazó el evento. Permanente: revisión humana')
      return 'error'
    }
    return r.alreadyProcessed ? 'ya' : 'nuevo'
  } catch (err) {
    log.error({ ...campos, tipoEvento: params.type, ...resumenError(err) }, 'Conciliación: no se pudo reportar a Saleor; la próxima corrida reintenta')
    return 'error'
  }
}

async function listarSeguro(
  listar: () => Promise<ListadoConciliacion>,
  log: LogConciliacion,
  paso: string,
): Promise<ListadoConciliacion | null> {
  try {
    return await listar()
  } catch (err) {
    log.error({ paso, ...resumenError(err) }, 'Conciliación: Saleor falló al listar; no se revisó nada en este paso')
    return null
  }
}

/**
 * Orden de revisión: primero las nunca revisadas, luego las revisadas hace más; a igualdad, la más vieja (M3: antes
 * se tomaban siempre las 20 más nuevas y las viejas no llegaban nunca). No muta la entrada.
 */
function priorizar<T>(items: readonly T[], clave: (x: T) => string, creada: (x: T) => number, memoria: MemoriaConciliacion): T[] {
  const turno = (x: T) => memoria.get(clave(x))?.revisada ?? Number.NEGATIVE_INFINITY
  const fecha = (x: T) => (Number.isFinite(creada(x)) ? creada(x) : Number.NEGATIVE_INFINITY)
  return [...items].sort((a, b) => turno(a) - turno(b) || fecha(a) - fecha(b))
}

/** Olvida las candidatas de un paso que ya no están en el listado (cerradas o fuera de la ventana). */
function podar(memoria: MemoriaConciliacion, prefijo: string, vigentes: ReadonlySet<string>): void {
  for (const k of memoria.keys()) if (k.startsWith(prefijo) && !vigentes.has(k)) memoria.delete(k)
}

/**
 * Log de una candidata: marca su turno y no repite el mismo aviso de revisión humana en cada corrida (el segundo y
 * siguientes van a `warn` con `repetido: true`). `fatal` nunca se rebaja: es dinero.
 */
function logDeCandidata(deps: DependenciasConciliacion, memoria: MemoriaConciliacion, clave: string): LogConciliacion {
  const { log } = deps
  const entrada = memoria.get(clave) ?? { revisada: 0, avisos: new Set<string>() }
  memoria.set(clave, { revisada: deps.ahora().getTime(), avisos: entrada.avisos })
  return {
    info: (obj, msg) => log.info(obj, msg),
    warn: (obj, msg) => log.warn(obj, msg),
    fatal: (obj, msg) => log.fatal(obj, msg),
    error: (obj, msg) => {
      if ((obj as { revisionHumana?: unknown }).revisionHumana === true) {
        if (entrada.avisos.has(msg)) return log.warn({ ...obj, repetido: true }, msg)
        entrada.avisos.add(msg)
      }
      log.error(obj, msg)
    },
  }
}

// ─── Doble cobro entre transacciones (B-3071) ───────────────────────────────────────────────────────────────────

export interface GrupoDobleCobro {
  orderId: string | null
  checkoutId: string | null
  /** Ordenadas por id. `psp`: los de sus `CHARGE_SUCCESS`; `ajena`: la creó otra App. */
  transacciones: Array<{ transactionId: string; importe: number; psp: string[]; ajena?: true }>
}

const estaCobrada = (t: TransaccionConciliable) => t.chargedAmount > 0 && t.events.some((e) => e.type === 'CHARGE_SUCCESS')

/**
 * Pedidos o carritos con dos o más transacciones cobradas y al menos una de esta App. Se agrupa por pedido y, si no
 * lo hay, por carrito; sin ninguno de los dos no se puede afirmar nada. Función pura.
 */
export function gruposConDobleCobro(transacciones: readonly TransaccionConciliable[], appId: string): GrupoDobleCobro[] {
  const porClave = new Map<string, TransaccionConciliable[]>()
  for (const t of transacciones) {
    const clave = t.orderId ?? t.checkoutId
    if (!clave || !estaCobrada(t)) continue
    porClave.set(clave, [...(porClave.get(clave) ?? []), t])
  }
  return [...porClave.values()]
    .filter((grupo) => grupo.length >= 2 && grupo.some((t) => deLaApp(t, appId)))
    .map((grupo) => ({
      orderId: grupo[0]!.orderId ?? null,
      checkoutId: grupo[0]!.checkoutId ?? null,
      transacciones: [...grupo]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((t) => ({
          transactionId: t.id,
          importe: t.chargedAmount,
          psp: [...new Set(t.events.flatMap((e) => (e.type === 'CHARGE_SUCCESS' && e.pspReference ? [e.pspReference] : [])))],
          ...(deLaApp(t, appId) ? {} : { ajena: true as const }),
        })),
    }))
}

/** Solo avisa: no reporta a Saleor ni consulta Mercado Pago; una persona decide si reembolsa. */
function avisarDoblesCobros(
  transacciones: readonly TransaccionConciliable[],
  appId: string,
  deps: DependenciasConciliacion,
  memoria: MemoriaConciliacion,
  r: ResultadoCobros,
): void {
  const grupos = gruposConDobleCobro(transacciones, appId).map((grupo) => ({
    clave: `doble:${grupo.transacciones.map((t) => t.transactionId).join(',')}`,
    grupo,
  }))
  podar(memoria, 'doble:', new Set(grupos.map((g) => g.clave)))
  for (const { clave, grupo } of grupos) {
    r.doblesCobros++
    r.revisionHumana++
    logDeCandidata(deps, memoria, clave).error(
      { ...grupo, revisionHumana: true },
      'Conciliación: dos transacciones cobradas del mismo carrito o pedido; posible doble cobro. Revisión humana',
    )
  }
}

// ─── Paso 1: cobros abiertos ────────────────────────────────────────────────────────────────────────────────────

function esCobroAbierto(t: TransaccionConciliable, appId: string): boolean {
  return (
    deLaApp(t, appId) &&
    t.chargedAmount === 0 &&
    t.events.some((e) => e.type === 'CHARGE_ACTION_REQUIRED') &&
    // B-3068: un CHARGE_FAILURE sin psp de otro autor (p. ej. la guardia de wompi) no cierra este cobro.
    t.events.every((e) => e.type !== 'CHARGE_SUCCESS' && !(e.type === 'CHARGE_FAILURE' && (e.pspReference || e.createdBy?.id === appId)))
  )
}

async function conciliarCobro(t: TransaccionConciliable, deps: DependenciasConciliacion, r: ResultadoCobros): Promise<void> {
  const { mercadopago, log } = deps
  let referencia: string
  try {
    referencia = referenciaParaMercadoPago(t.id)
  } catch {
    log.warn({ transactionId: t.id }, 'Conciliación: id de transacción sin la forma esperada; no se puede derivar la referencia, no se toca')
    return
  }
  const campos = { transactionId: t.id, referencia }
  r.candidatas++
  const solicitud = solicitudDeCobro(t)
  if (!solicitud) {
    r.revisionHumana++
    log.error({ ...campos, revisionHumana: true }, 'Conciliación: la transacción no tiene un único importe pedido; no se toca')
    return
  }

  let pagos: PagoMercadoPago[]
  try {
    pagos = await mercadopago.buscarPagosPorReferencia(referencia)
  } catch (err) {
    if (err instanceof MercadoPagoBusquedaIncompleta) {
      r.revisionHumana++
      log.error({ ...campos, revisionHumana: true }, 'Conciliación: búsqueda de pagos con más de una página; no se puede afirmar el estado')
    } else {
      r.sinComprobar++
      log.warn({ ...campos, ...resumenError(err) }, 'Conciliación: no se pudo consultar Mercado Pago; la próxima corrida reintenta')
    }
    return
  }

  const aprobados = pagos.filter((p) => p.status === 'approved')
  const buenos = aprobados.filter((p) => cuadra(p, solicitud))
  if (buenos.length > 0) {
    const pago = buenos[0]!
    if (aprobados.length > 1) {
      log.fatal({ ...campos, pagos: aprobados.map((p) => p.id), revisionHumana: true }, 'Conciliación: más de un pago aprobado para la transacción; posible doble cobro')
    }
    // M1 (revisión de seguridad de la parte 5): cobro sobre una transacción anulada. Se reporta (queda visible y
    // reembolsable en Saleor) pero nunca en silencio.
    if (t.events.some((e) => e.type === 'CANCEL_SUCCESS')) {
      log.fatal({ ...campos, pagoMercadoPago: pago.id, revisionHumana: true }, 'Conciliación: pago aprobado sobre una transacción anulada; se reporta, hay que reembolsarlo')
    }
    const res = await reportar(
      deps,
      {
        transactionId: t.id,
        type: 'CHARGE_SUCCESS',
        amount: solicitud.amount,
        pspReference: String(pago.id),
        message: MENSAJE_COBRO_CONCILIADO,
        availableActions: accionesParaResultado('CHARGE_SUCCESS'),
      },
      campos,
    )
    if (res === 'nuevo') {
      r.recuperadas++
      log.warn({ ...campos, pagoMercadoPago: pago.id }, 'Conciliación: pago aprobado que Saleor no tenía (se perdió una notificación); reportado')
    } else if (res === 'ya') r.yaReportadas++
    else r.errores++
    return
  }
  if (aprobados.length > 0) {
    r.revisionHumana++
    log.error(
      { ...campos, pagos: aprobados.map((p) => ({ id: p.id, importe: p.transaction_amount })), importeSaleor: solicitud.amount, revisionHumana: true },
      'Conciliación: pago aprobado con un importe o moneda distintos de lo pedido; no se reporta ni se cierra',
    )
    return
  }
  if (pagos.some((p) => EN_CURSO.has(p.status))) {
    r.enCurso++
    return
  }
  const raros = pagos.filter((p) => !SIN_COBRO.has(p.status))
  if (raros.length > 0) {
    r.revisionHumana++
    log.error(
      { ...campos, estados: raros.map((p) => estadoSeguro(p.status)), revisionHumana: true },
      'Conciliación: pago devuelto, en disputa, con contracargo o en estado desconocido, sin aprobado; no se cierra',
    )
    return
  }
  const pspReference = t.pspReference !== '' ? t.pspReference : `${PREFIJO_PSP_SIN_COBRO}${referencia}`
  const res = await reportar(
    deps,
    {
      transactionId: t.id,
      type: 'CHARGE_FAILURE',
      amount: solicitud.amount,
      pspReference,
      message: MENSAJE_PREFERENCIA_VENCIDA,
      availableActions: accionesParaResultado('CHARGE_FAILURE'),
    },
    campos,
  )
  if (res === 'nuevo') {
    r.cerradas++
    log.warn({ ...campos, pspReference, estados: pagos.map((p) => estadoSeguro(p.status)) }, 'Conciliación: preferencia vencida sin pago aprobado; CHARGE_FAILURE')
  } else if (res === 'ya') r.yaReportadas++
  else r.errores++
}

async function conciliarCobros(deps: DependenciasConciliacion, desde: Date): Promise<ResultadoCobros> {
  const r: ResultadoCobros = { candidatas: 0, recuperadas: 0, cerradas: 0, yaReportadas: 0, vigentes: 0, enCurso: 0, revisionHumana: 0, sinComprobar: 0, errores: 0, doblesCobros: 0, errorApi: false }
  const { log } = deps
  const listado = await listarSeguro(
    () =>
      deps.saleor.listarTransaccionesAbiertas({
        desde,
        alLlegarAlTope: () => log.warn({ paso: 'cobros' }, 'Conciliación: tope de páginas de Saleor; puede haber transacciones sin revisar'),
      }),
    log,
    'cobros',
  )
  if (!listado) {
    r.errorApi = true
    return r
  }
  const { appId } = listado
  if (!appId) {
    if (listado.transacciones.length > 0) log.warn({ paso: 'cobros' }, 'Conciliación: Saleor no devolvió el id de esta App; no se toca nada')
    return r
  }
  const memoria = deps.memoria ?? nuevaMemoriaConciliacion()
  // Un aviso nunca debe tumbar la conciliación.
  try {
    avisarDoblesCobros(listado.transacciones, appId, deps, memoria, r)
  } catch (err) {
    log.error({ paso: 'cobros', ...resumenError(err) }, 'Conciliación: falló la comprobación de doble cobro; requiere revisión humana')
  }
  const abiertas = listado.transacciones.filter((t) => esCobroAbierto(t, appId))
  // M3: la preferencia aún vigente (inicio + vigencia + margen) no se consulta: no se cerraría y gastaría turno. Un
  // aprobado sin notificar se recupera en la primera corrida tras el vencimiento.
  const limite = deps.ahora().getTime() - (EXPIRACION_PREFERENCIA_MS + MARGEN_CIERRE_MS)
  const vencidas = abiertas.filter((t) => {
    const inicio = inicioPreferencia(t)
    return !Number.isFinite(inicio) || inicio <= limite
  })
  r.vigentes = abiertas.length - vencidas.length
  if (vencidas.length > MAX_POR_CORRIDA) {
    log.warn({ paso: 'cobros', pendientes: vencidas.length - MAX_POR_CORRIDA }, 'Conciliación: más candidatas que el tope por corrida; el resto queda para la siguiente')
  }
  const clave = (t: TransaccionConciliable) => `cobro:${t.id}`
  podar(memoria, 'cobro:', new Set(vencidas.map(clave)))
  for (const t of priorizar(vencidas, clave, inicioPreferencia, memoria).slice(0, MAX_POR_CORRIDA)) {
    await conciliarCobro(t, { ...deps, log: logDeCandidata(deps, memoria, clave(t)) }, r)
  }
  return r
}

// ─── Paso 2: reembolsos pendientes ──────────────────────────────────────────────────────────────────────────────

const TIPOS_REEMBOLSO: ReadonlySet<string> = new Set(['REFUND_REQUEST', 'REFUND_SUCCESS', 'REFUND_FAILURE'])

function requestsAbiertos(t: TransaccionConciliable): EventoConFecha[] {
  const cerrados = new Set(t.events.filter((e) => (e.type === 'REFUND_SUCCESS' || e.type === 'REFUND_FAILURE') && e.pspReference).map((e) => e.pspReference))
  return t.events.filter((e) => e.type === 'REFUND_REQUEST' && e.pspReference && !cerrados.has(e.pspReference))
}

/** Ids de pago cobrados de la transacción (psp numérico de sus `CHARGE_SUCCESS`). */
function pagosCobrados(t: TransaccionConciliable): string[] {
  return [...new Set(t.events.filter((e) => e.type === 'CHARGE_SUCCESS' && e.pspReference && ID_NUMERICO.test(e.pspReference)).map((e) => e.pspReference!))]
}

type Decision =
  | { tipo: 'exito' | 'fallo'; mensaje: string; reembolso?: number }
  | { tipo: 'esperar'; motivo: string }
  | { tipo: 'sin-decidir'; motivo: string }
  | { tipo: 'sin-comprobar'; motivo: string }

function decisionPorEstado(reembolso: ReembolsoMercadoPago, sufijo = ''): Decision {
  const estado = reembolso.status ?? ''
  if (estado === 'approved') return { tipo: 'exito', mensaje: MENSAJE_REEMBOLSO_CONFIRMADO + sufijo, reembolso: reembolso.id }
  if (REEMBOLSO_FALLIDO.has(estado)) return { tipo: 'fallo', mensaje: `${MENSAJE_REEMBOLSO_FALLIDO} (${estado})${sufijo}`, reembolso: reembolso.id }
  return { tipo: 'esperar', motivo: `reembolso ${estadoSeguro(estado)}` }
}

async function decidirConId(t: TransaccionConciliable, request: EventoConFecha, deps: DependenciasConciliacion): Promise<Decision> {
  const pagos = pagosCobrados(t)
  if (pagos.length === 0) return { tipo: 'sin-decidir', motivo: 'sin pago cobrado en la transacción' }
  for (const idPago of pagos) {
    const reembolsos = await deps.mercadopago.listarReembolsos(idPago)
    const propio = reembolsos.find((x) => String(x.id) === request.pspReference)
    if (propio) return decisionPorEstado(propio)
  }
  return { tipo: 'sin-decidir', motivo: 'Mercado Pago no lista el reembolso' }
}

/** Ventana de casado `[creada − holgura, creada + plazo del webhook + holgura]`. */
function enVentana(fecha: number, creada: number): boolean {
  return fecha >= creada - HOLGURA_CASADO_MS && fecha <= creada + PLAZO_GLOBAL_MS + HOLGURA_CASADO_MS
}

async function decidirSinId(t: TransaccionConciliable, request: EventoConFecha, idPago: string, deps: DependenciasConciliacion): Promise<Decision> {
  // Otro sin-id del mismo importe, abierto O YA CERRADO: un cerrado pudo casarse con el mismo reembolso de MP (su psp
  // es el sin-id, no el id real, así que ese reembolso no figura entre los conocidos). Sin id no se distingue.
  const otrosSinId = t.events.filter(
    (e) =>
      e.type === 'REFUND_REQUEST' &&
      e.pspReference !== request.pspReference &&
      pagoDeReferenciaSinId(e.pspReference) !== undefined &&
      e.amount === request.amount,
  )
  if (otrosSinId.length > 0) return { tipo: 'sin-decidir', motivo: 'otro reembolso sin id del mismo importe' }
  let pesos: number
  try {
    pesos = pesosCopDesdeSaleor(request.amount, request.currency ?? MONEDA_COP)
  } catch {
    return { tipo: 'sin-decidir', motivo: 'importe del request no convertible a pesos' }
  }
  const conocidos = new Set(t.events.filter((e) => TIPOS_REEMBOLSO.has(e.type) && e.pspReference).map((e) => e.pspReference))
  const creada = Date.parse(request.createdAt)
  if (!Number.isFinite(creada)) return { tipo: 'sin-decidir', motivo: 'request sin fecha' }

  const reembolsos = await deps.mercadopago.listarReembolsos(idPago)
  // Reembolsos que Saleor no conoce. Del importe pedido: candidatos. Solo CERO permite afirmar «no se creó»: uno fuera
  // de la ventana (MP lo procesó tarde tras un 5xx, relojes distintos) no se ignora, se deja a una persona.
  const desconocidos = reembolsos.filter((x) => !conocidos.has(String(x.id)))
  const candidatos = desconocidos.filter((x) => x.amount === pesos)
  if (candidatos.length === 0) {
    if (deps.ahora().getTime() - creada <= MARGEN_REEMBOLSO_MS) return { tipo: 'esperar', motivo: 'sin candidatos aún' }
    // M4 (revisión de seguridad): «no se creó» exige además que NINGÚN reembolso desconocido, de cualquier importe
    // (o sin fecha legible), caiga en la ventana: el importe que MP registra puede no ser exactamente el pedido.
    const enLaVentana = desconocidos.filter((x) => {
      const f = Date.parse(x.date_created ?? '')
      return !Number.isFinite(f) || enVentana(f, creada)
    })
    if (enLaVentana.length > 0) return { tipo: 'sin-decidir', motivo: 'reembolso desconocido de otro importe en la ventana' }
    return { tipo: 'fallo', mensaje: MENSAJE_REEMBOLSO_NO_REGISTRADO }
  }
  const unico = candidatos.length === 1 ? candidatos[0]! : undefined
  const fecha = Date.parse(unico?.date_created ?? '')
  if (unico && Number.isFinite(fecha) && enVentana(fecha, creada)) return decisionPorEstado(unico, '; casado por importe y fecha, sin id')
  return { tipo: 'sin-decidir', motivo: candidatos.length > 1 ? 'varios reembolsos candidatos' : 'reembolso candidato sin fecha o fuera de la ventana' }
}

async function conciliarReembolso(
  t: TransaccionConciliable,
  request: EventoConFecha,
  deps: DependenciasConciliacion,
  r: ResultadoReembolsos,
): Promise<void> {
  const { log } = deps
  const psp = request.pspReference!
  const idPagoSinId = pagoDeReferenciaSinId(psp)
  const campos = { transactionId: t.id, pspReference: psp, importe: request.amount }
  r.candidatas++

  let decision: Decision
  try {
    if (idPagoSinId) decision = await decidirSinId(t, request, idPagoSinId, deps)
    else if (ID_NUMERICO.test(psp)) decision = await decidirConId(t, request, deps)
    else decision = { tipo: 'sin-decidir', motivo: 'psp con forma desconocida' }
  } catch (err) {
    if (err instanceof MercadoPagoRespuestaInvalida) {
      // [NV] la forma del listado: reintentar no la cambia. Una persona lo mira (como la búsqueda de varias páginas).
      decision = { tipo: 'sin-decidir', motivo: 'listado de reembolsos sin la forma esperada' }
    } else {
      decision = { tipo: 'sin-comprobar', motivo: 'Mercado Pago no respondió' }
      log.warn({ ...campos, ...resumenError(err) }, 'Conciliación: no se pudieron consultar los reembolsos en Mercado Pago; la próxima corrida reintenta')
    }
  }

  if (decision.tipo === 'esperar') {
    r.enEspera++
    const vencido = deps.ahora().getTime() - Date.parse(request.createdAt) > MARGEN_REEMBOLSO_MS
    if (vencido) log.warn({ ...campos, motivo: decision.motivo, revisionHumana: true }, 'Conciliación: reembolso sin resolver pasado el margen')
    return
  }
  if (decision.tipo === 'sin-comprobar') {
    r.sinComprobar++
    return
  }
  if (decision.tipo === 'sin-decidir') {
    r.sinDecidir++
    log.error({ ...campos, motivo: decision.motivo, revisionHumana: true }, 'Conciliación: reembolso pendiente que no se puede decidir solo; revisión humana')
    return
  }

  const type = decision.tipo === 'exito' ? 'REFUND_SUCCESS' : 'REFUND_FAILURE'
  const res = await reportar(deps, { transactionId: t.id, type, amount: request.amount, pspReference: psp, message: decision.mensaje }, campos)
  if (res === 'nuevo') {
    if (decision.tipo === 'exito') r.cerradasExito++
    else r.cerradasFallo++
    log.warn({ ...campos, tipoEvento: type, reembolsoMercadoPago: decision.reembolso ?? null }, 'Conciliación: reembolso pendiente cerrado')
  } else if (res === 'ya') r.yaCerradas++
  else r.errores++
}

async function conciliarReembolsos(deps: DependenciasConciliacion, desde: Date): Promise<ResultadoReembolsos> {
  const r: ResultadoReembolsos = { candidatas: 0, cerradasExito: 0, cerradasFallo: 0, yaCerradas: 0, enEspera: 0, sinDecidir: 0, sinComprobar: 0, errores: 0, errorApi: false }
  const { log } = deps
  const listado = await listarSeguro(
    () =>
      deps.saleor.listarTransaccionesConReembolso({
        desde,
        alLlegarAlTope: () => log.warn({ paso: 'reembolsos' }, 'Conciliación: tope de páginas de Saleor; puede haber reembolsos sin revisar'),
      }),
    log,
    'reembolsos',
  )
  if (!listado) {
    r.errorApi = true
    return r
  }
  const { appId } = listado
  if (!appId) return r
  const pendientes = listado.transacciones
    .filter((t) => deLaApp(t, appId) && t.refundPendingAmount > 0)
    .flatMap((t) => requestsAbiertos(t).map((request) => ({ t, request })))
  if (pendientes.length > MAX_POR_CORRIDA) {
    log.warn({ paso: 'reembolsos', pendientes: pendientes.length - MAX_POR_CORRIDA }, 'Conciliación: más reembolsos pendientes que el tope por corrida; el resto queda para la siguiente')
  }
  const memoria = deps.memoria ?? nuevaMemoriaConciliacion()
  type Pendiente = (typeof pendientes)[number]
  const clave = (p: Pendiente) => `reembolso:${p.t.id}|${p.request.pspReference}`
  podar(memoria, 'reembolso:', new Set(pendientes.map(clave)))
  for (const p of priorizar(pendientes, clave, (x) => Date.parse(x.request.createdAt), memoria).slice(0, MAX_POR_CORRIDA)) {
    await conciliarReembolso(p.t, p.request, { ...deps, log: logDeCandidata(deps, memoria, clave(p)) }, r)
  }
  return r
}

/** Una corrida completa. NUNCA lanza. */
export async function conciliarMercadoPago(deps: DependenciasConciliacion): Promise<ResultadoConciliacion> {
  const desde = new Date(deps.ahora().getTime() - VENTANA_CONCILIACION_MS)
  const cobros = await conciliarCobros(deps, desde)
  const reembolsos = await conciliarReembolsos(deps, desde)
  deps.log.info({ cobros, reembolsos }, 'Conciliación de Mercado Pago terminada')
  return { cobros, reembolsos }
}
