/**
 * Guardia de segundo cobro de Mercado Pago (B-430 parte 3, B-2820), calcada de `apps/wompi/src/lib/guardia-segundo-cobro.ts`
 * (B-2616): antes de crear una preferencia se comprueba que el checkout no tenga otra transacción viva con un pago
 * aprobado o en curso en Mercado Pago. Saleor solo sabe lo que se le ha reportado; quien decide es Mercado Pago.
 *
 * Diferencias con wompi:
 * - Las transacciones del checkout NO se piden a Saleor por GraphQL: llegan en el propio payload de
 *   TRANSACTION_INITIALIZE_SESSION (`sourceObject.transactions`, y el id de esta App en `recipient.id`; ver
 *   `manifest.ts`). Sin cliente de Saleor, sin red fuera de Mercado Pago, y el dato es el del instante del evento.
 * - Una candidata se consulta SIEMPRE por su `external_reference` (`buscarPagosPorReferencia`): en Mercado Pago el
 *   pspReference de una transacción en curso es la preferencia, no un pago, y los pagos cuelgan de la referencia.
 * - Bloquean los pagos `approved`, `authorized`, `pending`, `in_process` e `in_mediation` (dinero cobrado o en camino).
 *   `rejected`, `cancelled`, `refunded` y `charged_back` no: no hay dinero vivo del comprador en esa transacción.
 * - Una transacción de OTRA App del checkout (B-3060) no se puede preguntar a su pasarela: si `ajenaViva`, bloquea
 *   sin consultar nada, con tope de edad `TTL_AJENA_MS` (5 min, B-3061; `TTL_BLOQUEO_MS` es solo de las propias).
 * - Sin tope de edad para las candidatas con preferencia (H-1): un pago en efectivo queda `pending` días.
 * - Ventana de carrera como wompi (M-1): una candidata sin pagos de menos de 30 s y anterior a la mía bloquea.
 * - Fase 2 (B-3070), solo si la fase 1 decide proceder: una preferencia anterior aún vigente y sin pago que bloquee
 *   (también la de una transacción propia cerrada con `CHARGE_FAILURE`) se VENCE (`PUT`) y se vuelve a buscar sus pagos
 *   antes de crear la nueva, para no dejar dos preferencias pagables. Si no se puede asegurar, bloquea con «reintente». La transacción anterior no
 *   se cierra en Saleor. Riesgos en `docs/mercadopago-estados.md`.
 *
 * Contrato: NUNCA lanza. Sin datos del checkout deja pasar (fail-open, como wompi cuando Saleor no responde); si
 * Mercado Pago no contesta sobre una candidata, bloquea con «reintente».
 */

import { createHash } from 'node:crypto'
import { EXPIRACION_PREFERENCIA_MS, HOLGURA_RELOJ_MS, PSP_PREFERENCIA } from './preferencia.js'
import { referenciaParaMercadoPago } from './referencia.js'
import { esReferenciaFallida } from './referencia-fallida.js'
import { MercadoPagoHttpError } from '../mercadopago/error.js'
import type { ClienteMercadoPago } from '../mercadopago/tipos.js'

/** Mensajes fijos hacia Saleor: el texto de un error va solo al log. */
export const MENSAJE_PAGO_EN_CURSO = 'Ya hay un pago en curso para este carrito'
export const MENSAJE_SIN_COMPROBAR = 'No se pudo comprobar un pago anterior; reintente'
/** B-3068: el storefront lo reconoce por este literal (`paymentErrors.ts`) y la otra App usa el mismo. */
export const MENSAJE_TRANSACCION_AJENA = 'Este pago se inició con otro medio de pago'

/**
 * Edad máxima de una candidata SIN preferencia (sin `pspReference`): igual que la vigencia de la preferencia y el TTL
 * por defecto de wompi. Las que tienen preferencia se consultan sin tope de edad (H-1): un pago en efectivo o ticket
 * (p. ej. Efecty) puede seguir `pending` días después de vencer la preferencia y aún aprobarse.
 */
export const TTL_BLOQUEO_MS = 30 * 60_000
/** Por debajo de esta edad, una candidata sin pagos puede estar llevando al comprador a pagar ahora mismo (wompi). */
export const VENTANA_CARRERA_MS = 30_000
/** Tope de consultas a Mercado Pago por inicio: caben en el plazo del webhook. */
export const MAX_CANDIDATAS = 5
/** Tope de toda la fase de consultas (en paralelo): deja plazo para crear la preferencia. */
const TIMEOUT_FASE_MS = 4_000
/** Tope de toda la fase 2: vencer, releer la preferencia si el PUT se rechaza y volver a buscar pagos (B-3070). */
const TIMEOUT_VENCER_MS = 3_000
/** Plazo que debe quedar tras la fase 2 para crear la preferencia nueva. */
const MARGEN_CREAR_MS = 4_000
/** Una candidata más vieja ya tiene la preferencia vencida: no hay nada que vencer. */
const EDAD_MAXIMA_VENCIBLE_MS = EXPIRACION_PREFERENCIA_MS + HOLGURA_RELOJ_MS
/** El vencimiento se fecha un poco atrás para que ya esté pasado aunque el reloj de Mercado Pago vaya retrasado. */
const ATRASO_VENCIMIENTO_MS = 60_000
export const ESTADOS_QUE_BLOQUEAN: readonly string[] = ['approved', 'authorized', 'pending', 'in_process', 'in_mediation']
const BLOQUEAN: ReadonlySet<string> = new Set(ESTADOS_QUE_BLOQUEAN)
const PREFIJO_CHECKOUT = 'Checkout:'

type Autor = { __typename?: unknown; id?: unknown } | null
interface Evento {
  type: unknown
  pspReference: unknown
  createdBy: Autor
}
interface Transaccion {
  id: string
  pspReference: string
  createdAt: string
  createdBy: Autor
  events: Evento[]
}

function objeto(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined
}

function autor(v: unknown): Autor {
  const o = objeto(v)
  return o ? { __typename: o.__typename, id: o.id } : null
}

/** Normaliza una transacción del payload; una mal formada se descarta (no puede ser candidata). */
function transaccion(v: unknown): Transaccion | undefined {
  const o = objeto(v)
  if (!o || typeof o.id !== 'string' || typeof o.createdAt !== 'string' || Number.isNaN(Date.parse(o.createdAt))) return undefined
  const eventos = Array.isArray(o.events) ? o.events : []
  return {
    id: o.id,
    pspReference: typeof o.pspReference === 'string' ? o.pspReference : '',
    createdAt: o.createdAt,
    createdBy: autor(o.createdBy),
    events: eventos.flatMap((e) => {
      const oe = objeto(e)
      return oe ? [{ type: oe.type, pspReference: oe.pspReference, createdBy: autor(oe.createdBy) }] : []
    }),
  }
}

/** ¿El autor es esta App? Sin `appId` conocido vale cualquier App. */
function esNuestraApp(a: Autor, appId: string | undefined): boolean {
  return Boolean(a?.id) && (appId === undefined || a?.id === appId)
}

/** Otra App o un usuario. Sin autor o sin `appId` no se puede afirmar: se considera propia. */
function esAjena(t: Transaccion, appId: string | undefined): boolean {
  return appId !== undefined && t.createdBy !== null && t.createdBy.id !== appId
}

/**
 * ¿El evento trae un id de Mercado Pago? La referencia sintética de un REFUND/CANCEL_FAILURE (`…:reembolso-fallido:<uuid>`,
 * `sin-psp:…`) no lo es: ni rastro de cobro ni preferencia creada (B-2879).
 */
function conPspDeMercadoPago(e: { pspReference: unknown }): boolean {
  return Boolean(e.pspReference) && !esReferenciaFallida(e.pspReference)
}

function conIndicioDeCobro(t: Transaccion): boolean {
  return Boolean(t.pspReference) || t.events.some((e) => conPspDeMercadoPago(e) || e.type === 'CHARGE_ACTION_REQUIRED')
}

/** Cobrada, o fallada con prueba (mismo criterio que wompi). */
function tieneResultadoFinal(t: Transaccion, appId: string | undefined): boolean {
  return t.events.some(
    (e) =>
      e.type === 'CHARGE_SUCCESS' ||
      (e.type === 'CHARGE_FAILURE' && (Boolean(e.pspReference) || (esNuestraApp(e.createdBy, appId) && !conIndicioDeCobro(t)))),
  )
}

/**
 * Tope de las transacciones de OTRA App (B-3061): espera máxima para poder pagar con esta pasarela. Fijo, sin variable
 * de entorno. Desde ese minuto puede haber doble cobro entre pasarelas (ver `docs/mercadopago-estados.md`).
 */
export const TTL_AJENA_MS = 5 * 60_000

/** Otra App (no un usuario) con indicio de cobro y sin resultado final, sin mirar la edad. */
function ajenaSinFinal(t: Transaccion, appId: string | undefined): boolean {
  if (appId === undefined || t.createdBy?.__typename !== 'App' || t.createdBy.id === appId) return false
  const conFinal = t.events.some(
    (e) => e.type === 'CHARGE_SUCCESS' || (e.type === 'CHARGE_FAILURE' && Boolean(e.pspReference)),
  )
  return conIndicioDeCobro(t) && !conFinal
}

/** Ajenas sin final que ya pasaron el tope corto pero no los 30 min: se dejan pasar y se avisa (B-3061). */
function ajenasDejadasPasar(transacciones: readonly Transaccion[], miId: string, appId: string | undefined, ahora: Date): string[] {
  return transacciones
    .filter((t) => {
      const edad = ahora.getTime() - Date.parse(t.createdAt)
      return t.id !== miId && edad >= TTL_AJENA_MS && edad < TTL_BLOQUEO_MS && ajenaSinFinal(t, appId)
    })
    .map((t) => t.id)
}

/**
 * ¿Transacción de OTRA App que puede estar cobrando este checkout (B-3060)? Todo a la vez: autor App distinta de esta
 * (las de usuarios se ignoran; sin `appId` no se puede afirmar), con indicio de cobro, sin resultado final en Saleor
 * (cobro, o fallo con `pspReference`, también el sintético `sin-cobro:…`) y creada hace menos de `TTL_AJENA_MS`. La edad sale de
 * `createdAt`, no del último evento; una fecha ilegible no bloquea. La propia transacción la excluye quien llama.
 */
export function ajenaViva(t: Transaccion, appId: string | undefined, ahora: Date): boolean {
  return ajenaSinFinal(t, appId) && ahora.getTime() - Date.parse(t.createdAt) < TTL_AJENA_MS
}

/**
 * B-3068: ¿la transacción que Saleor manda a iniciar es de otra App? Pasa si el storefront reutiliza la clave de
 * idempotencia con otra pasarela. Sin `appId`, autor App o la transacción en la lista no se puede afirmar.
 */
function esDeOtraApp(t: Transaccion | undefined, appId: string | undefined): boolean {
  const autor = t?.createdBy
  return appId !== undefined && autor?.__typename === 'App' && Boolean(autor.id) && autor.id !== appId
}

/** ¿Llegó a crearse una preferencia? Su id queda como `pspReference` de la transacción o de algún evento. */
function conPreferencia(t: Transaccion): boolean {
  return Boolean(t.pspReference) || t.events.some(conPspDeMercadoPago)
}

function seleccionarCandidatas(transacciones: readonly Transaccion[], miId: string, appId: string | undefined, ahora: Date) {
  return transacciones
    .filter((t) => t.id !== miId && !esAjena(t, appId) && !tieneResultadoFinal(t, appId))
    .filter((t) => conPreferencia(t) || ahora.getTime() - Date.parse(t.createdAt) < TTL_BLOQUEO_MS)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_CANDIDATAS)
}

/** La más antigua de dos inicios simultáneos procede; a igual instante desempata el id (como wompi). */
function esAnterior(a: { id: string; createdAt: string }, b: { id: string; createdAt: string }): boolean {
  const diferencia = Date.parse(a.createdAt) - Date.parse(b.createdAt)
  return diferencia === 0 ? a.id < b.id : diferencia < 0
}

type Consulta = { tipo: 'mercadopago'; estados: string[] } | { tipo: 'fallo' }

type Registrar = (campos: object, mensaje: string) => void

export interface ParametrosGuardia {
  /** `sourceObject` del payload: un Checkout con `transactions`. */
  sourceObject: unknown
  /** `recipient.id` del payload: el id de esta App en Saleor. */
  appId: unknown
  transactionId: string
  mercadopago: Pick<ClienteMercadoPago, 'buscarPagosPorReferencia' | 'vencerPreferencia' | 'obtenerPreferencia'>
  /** Plazo global del webhook. */
  signal: AbortSignal
  restanteMs: () => number
  log: { info: Registrar; warn: Registrar; error: Registrar }
  ahora?: () => Date
}

export type ResultadoGuardia = { bloquear: false } | { bloquear: true; message: string }

async function consultar(candidata: Transaccion, p: ParametrosGuardia, signal: AbortSignal): Promise<Consulta> {
  try {
    const pagos = await p.mercadopago.buscarPagosPorReferencia(referenciaParaMercadoPago(candidata.id), signal)
    return { tipo: 'mercadopago', estados: pagos.map((x) => x.status) }
  } catch (err) {
    p.log.error(
      { err, transaccionPrevia: candidata.id, restanteMs: p.restanteMs() },
      'Guardia de segundo cobro: Mercado Pago no respondió sobre una transacción previa',
    )
    return { tipo: 'fallo' }
  }
}

/** Ids de preferencia que dejó la transacción: su `pspReference` y los de sus eventos. */
function idsDePreferencia(t: Transaccion): string[] {
  return [t.pspReference, ...t.events.map((e) => e.pspReference)].filter(
    (psp): psp is string => typeof psp === 'string' && PSP_PREFERENCIA.test(psp) && !esReferenciaFallida(psp),
  )
}

interface PorVencer {
  candidata: Transaccion
  preferencias: string[]
}

/**
 * Propias cerradas con `CHARGE_FAILURE` (p. ej. un `cancelled`): la fase 1 no las consulta, pero su preferencia puede
 * seguir pagable.
 */
function seleccionarFalladas(transacciones: readonly Transaccion[], miId: string, appId: string | undefined): Transaccion[] {
  return transacciones.filter(
    (t) => t.id !== miId && !esAjena(t, appId) && tieneResultadoFinal(t, appId) && !t.events.some((e) => e.type === 'CHARGE_SUCCESS'),
  )
}

/** Las que aún tienen la preferencia vigente, las más recientes primero y como mucho `MAX_CANDIDATAS` ids. */
function seleccionarPorVencer(previas: readonly Transaccion[], ahora: Date, log: ParametrosGuardia['log']): PorVencer[] {
  const vistos = new Set<string>()
  let sobrantes = 0
  const porVencer = previas
    .filter((t) => ahora.getTime() - Date.parse(t.createdAt) < EDAD_MAXIMA_VENCIBLE_MS)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .flatMap((candidata) => {
      const nuevos = [...new Set(idsDePreferencia(candidata))].filter((id) => !vistos.has(id))
      const preferencias = nuevos.slice(0, Math.max(0, MAX_CANDIDATAS - vistos.size))
      sobrantes += nuevos.length - preferencias.length
      preferencias.forEach((id) => vistos.add(id))
      return preferencias.length > 0 ? [{ candidata, preferencias }] : []
    })
  if (sobrantes > 0) {
    log.warn({ preferenciasSinVencer: sobrantes }, 'Guardia de segundo cobro: más preferencias vigentes que el tope; quedan sin vencer')
  }
  return porVencer
}

/** Ya pasado y posterior a la creación de la preferencia; nunca en el futuro aunque `createdAt` venga adelantado. */
function instanteDeVencimiento(createdAt: string, ahora: Date): Date {
  return new Date(Math.min(ahora.getTime(), Math.max(ahora.getTime() - ATRASO_VENCIMIENTO_MS, Date.parse(createdAt))))
}

/** ¿El `expiration_date_to` que devuelve Mercado Pago ya pasó? Cualquier duda es «no». */
function haVencido(hasta: unknown, ahora: Date): boolean {
  return typeof hasta === 'string' && Date.parse(hasta) <= ahora.getTime()
}

const resumen = (valor: string) => createHash('sha256').update(valor).digest('hex').slice(0, 32)

/** El id de preferencia entra en el primer resumen: dos preferencias de una transacción no comparten clave. */
function claveVencer(anteriorId: string, preferencia: string, miId: string): string {
  return `vencer-guardia-${resumen(`${anteriorId}:${preferencia}`)}-${resumen(miId)}`
}

/** Tras un PUT rechazado: ¿Mercado Pago dice que la preferencia ya venció? Cualquier duda es «no». */
async function yaVencida(preferencia: string, p: ParametrosGuardia, ahora: Date, signal: AbortSignal): Promise<boolean> {
  try {
    const { expiration_date_to: hasta } = await p.mercadopago.obtenerPreferencia(preferencia, signal)
    return haVencido(hasta, ahora)
  } catch (err) {
    p.log.error({ err, preferencia }, 'Guardia de segundo cobro: no se pudo releer la preferencia anterior')
    return false
  }
}

/** `true` solo si consta que la preferencia quedó vencida. */
async function vencer(v: PorVencer, preferencia: string, p: ParametrosGuardia, ahora: Date, signal: AbortSignal): Promise<boolean> {
  const campos = { transaccionPrevia: v.candidata.id, preferencia }
  try {
    const claveIdempotencia = claveVencer(v.candidata.id, preferencia, p.transactionId)
    const venceEn = instanteDeVencimiento(v.candidata.createdAt, ahora)
    const { expiration_date_to: hasta } = await p.mercadopago.vencerPreferencia(preferencia, { venceEn, claveIdempotencia }, signal)
    // Sin el campo basta el 2xx; si viene, tiene que decir que ya venció.
    if (hasta === undefined || hasta === null || haVencido(hasta, ahora)) return true
    p.log.error({ ...campos, revisionHumana: true }, 'Guardia de segundo cobro: la preferencia anterior sigue vigente tras el PUT')
    return false
  } catch (err) {
    if (err instanceof MercadoPagoHttpError && err.status >= 400 && err.status < 500) {
      if (await yaVencida(preferencia, p, ahora, signal)) return true
      p.log.error({ ...campos, err, revisionHumana: true }, 'Guardia de segundo cobro: Mercado Pago no deja vencer la preferencia anterior')
      return false
    }
    p.log.error({ ...campos, err, restanteMs: p.restanteMs() }, 'Guardia de segundo cobro: no se pudo vencer la preferencia anterior')
    return false
  }
}

/** Vence las preferencias de una candidata y vuelve a buscar: pudo pagarse entre la fase 1 y el PUT. */
async function vencerYReconsultar(v: PorVencer, p: ParametrosGuardia, ahora: Date, signal: AbortSignal): Promise<Consulta> {
  const vencidas = await Promise.all(v.preferencias.map((id) => vencer(v, id, p, ahora, signal)))
  return vencidas.every(Boolean) ? consultar(v.candidata, p, signal) : { tipo: 'fallo' }
}

/** Fase 2 (B-3070): solo se llama cuando la fase 1 decidió proceder. */
async function vencerAnteriores(porVencer: PorVencer[], p: ParametrosGuardia, ahora: Date): Promise<ResultadoGuardia> {
  const signal = AbortSignal.any([p.signal, AbortSignal.timeout(TIMEOUT_VENCER_MS)])
  const consultas = await Promise.all(porVencer.map((v) => vencerYReconsultar(v, p, ahora, signal)))
  const viva = consultas.some((c) => c.tipo === 'mercadopago' && c.estados.some((e) => BLOQUEAN.has(e)))
  const sinComprobar = consultas.some((c) => c.tipo === 'fallo') || p.restanteMs() < MARGEN_CREAR_MS
  const decision = viva ? 'en_curso' : sinComprobar ? 'sin_comprobar' : 'proceder'
  const campos = {
    decision,
    vencidas: porVencer.map((v) => ({ id: v.candidata.id, preferencias: v.preferencias })),
    restanteMs: p.restanteMs(),
  }
  if (decision === 'proceder') {
    p.log.info(campos, 'Guardia de segundo cobro: preferencias anteriores vencidas')
    return { bloquear: false }
  }
  p.log.warn(campos, 'Guardia de segundo cobro: no se crea otra preferencia')
  return { bloquear: true, message: decision === 'en_curso' ? MENSAJE_PAGO_EN_CURSO : MENSAJE_SIN_COMPROBAR }
}

/** Las transacciones del checkout del payload, o `undefined` si no hay checkout (no aplica) o no vino la lista. */
function transaccionesDelCheckout(sourceObject: unknown, log: ParametrosGuardia['log']): Transaccion[] | undefined {
  const o = objeto(sourceObject)
  if (!o || typeof o.id !== 'string' || (o.__typename !== undefined && o.__typename !== 'Checkout')) return undefined
  if (!Buffer.from(o.id, 'base64').toString('utf8').startsWith(PREFIJO_CHECKOUT)) return undefined
  if (!Array.isArray(o.transactions)) {
    log.warn({}, 'Guardia de segundo cobro: el payload no trae las transacciones del checkout (¿subscription antigua?); se continúa sin comprobar')
    return undefined
  }
  return o.transactions.flatMap((t) => transaccion(t) ?? [])
}

export async function comprobarSegundoCobro(p: ParametrosGuardia): Promise<ResultadoGuardia> {
  const transacciones = transaccionesDelCheckout(p.sourceObject, p.log)
  if (!transacciones) return { bloquear: false }

  const appId = typeof p.appId === 'string' && p.appId !== '' ? p.appId : undefined
  // B-3068: sin pspReference, data ni actions en la respuesta (la pone el webhook): un fallo con psp sería final y
  // liberaría el cobro vivo de la otra pasarela. Sin TTL ni indicio de cobro.
  if (esDeOtraApp(transacciones.find((t) => t.id === p.transactionId), appId)) {
    p.log.warn(
      { decision: 'transaccion_ajena', restanteMs: p.restanteMs() },
      'Guardia de segundo cobro: la transacción es de otra App; no se crea el cobro',
    )
    return { bloquear: true, message: MENSAJE_TRANSACCION_AJENA }
  }
  const ahora = (p.ahora ?? (() => new Date()))()
  const ajena = transacciones.find((t) => t.id !== p.transactionId && ajenaViva(t, appId, ahora))
  if (ajena) {
    p.log.warn(
      { decision: 'en_curso', transaccionAjena: ajena.id, restanteMs: p.restanteMs() },
      'Guardia de segundo cobro: otra App tiene un cobro vivo en este checkout; no se crea otra preferencia',
    )
    return { bloquear: true, message: MENSAJE_PAGO_EN_CURSO }
  }
  const dejadasPasar = ajenasDejadasPasar(transacciones, p.transactionId, appId, ahora)
  if (dejadasPasar.length > 0) {
    p.log.warn(
      { ajenasDejadasPasar: dejadasPasar, restanteMs: p.restanteMs() },
      'Guardia de segundo cobro: cobro sin resultado de otra App con más de 5 min; ya no bloquea',
    )
  }
  const candidatas = seleccionarCandidatas(transacciones, p.transactionId, appId, ahora)
  const falladas = seleccionarFalladas(transacciones, p.transactionId, appId)
  if (candidatas.length === 0 && falladas.length === 0) return { bloquear: false }

  const signal = AbortSignal.any([p.signal, AbortSignal.timeout(TIMEOUT_FASE_MS)])
  const consultadas = await Promise.all(candidatas.map(async (c) => ({ candidata: c, consulta: await consultar(c, p, signal) })))
  const viva = consultadas.some(({ consulta }) => consulta.tipo === 'mercadopago' && consulta.estados.some((e) => BLOQUEAN.has(e)))
  // Si mi transacción aún no aparece en la lista, es la más nueva.
  const mia = transacciones.find((t) => t.id === p.transactionId) ?? { id: p.transactionId, createdAt: ahora.toISOString() }
  const carreraPerdida = consultadas.some(
    ({ candidata, consulta }) =>
      consulta.tipo === 'mercadopago' &&
      consulta.estados.length === 0 &&
      ahora.getTime() - Date.parse(candidata.createdAt) < VENTANA_CARRERA_MS &&
      esAnterior(candidata, mia),
  )
  const fallo = consultadas.some(({ consulta }) => consulta.tipo === 'fallo')
  const decision = viva ? 'en_curso' : fallo ? 'sin_comprobar' : carreraPerdida ? 'en_curso' : 'proceder'
  const campos = {
    decision,
    candidatas: consultadas.map(({ candidata, consulta }) => ({ id: candidata.id, ...consulta })),
    restanteMs: p.restanteMs(),
  }
  if (decision === 'proceder') {
    p.log.info(campos, 'Guardia de segundo cobro: sin otro pago vivo')
    // Aquí ninguna candidata tiene un estado que bloquee ni una consulta fallida.
    const porVencer = seleccionarPorVencer([...candidatas, ...falladas], ahora, p.log)
    return porVencer.length > 0 ? vencerAnteriores(porVencer, p, ahora) : { bloquear: false }
  }
  p.log.warn(campos, 'Guardia de segundo cobro: no se crea otra preferencia')
  return { bloquear: true, message: decision === 'en_curso' ? MENSAJE_PAGO_EN_CURSO : MENSAJE_SIN_COMPROBAR }
}
