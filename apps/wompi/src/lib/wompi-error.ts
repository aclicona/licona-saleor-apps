import type { MedioConsultado } from './medio-reembolsable.js'

/**
 * Respuesta HTTP no-2xx de Wompi. Lleva el `status` para que un handler pueda
 * distinguir un rechazo cierto (4xx de validación: la petición no se procesó)
 * de un estado desconocido (5xx, timeout, red), que NO es un rechazo.
 */
export class WompiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Cuerpo JSON de la respuesta de error, si lo hubo. Dato externo sin validar: solo para clasificar. */
    readonly cuerpo?: unknown,
  ) {
    super(message)
    this.name = 'WompiHttpError'
  }
}

/** 408/429 piden reintento: la petición pudo no procesarse, pero no es un rechazo definitivo. */
const ESTADOS_4XX_REINTENTABLES = new Set([408, 429])

/** ¿Es un 4xx que Wompi emite al rechazar la petición sin crear nada? */
export function esRechazoDefinitivo(error: unknown): error is WompiHttpError {
  return (
    error instanceof WompiHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    !ESTADOS_4XX_REINTENTABLES.has(error.status)
  )
}

/**
 * ¿Es el 422 «la referencia ya ha sido usada» al crear una transacción (B-1095)? Forma medida en sandbox el
 * 2026-10-09: `422 {"error":{"type":"INPUT_VALIDATION_ERROR","messages":{"reference":["La referencia ya ha sido usada"]}}}`.
 * Se reconoce por la CLAVE `messages.reference` (no por el texto, que es localizable), solo con status 422: un 422 por
 * otro campo (token de tarjeta, teléfono...) no la trae y sigue siendo un rechazo definitivo.
 */
export function esReferenciaDuplicada(error: unknown): boolean {
  if (!(error instanceof WompiHttpError) || error.status !== 422) return false
  const mensajes = (error.cuerpo as { error?: { messages?: Record<string, unknown> } } | null | undefined)?.error?.messages
  const ref = mensajes?.reference
  return Array.isArray(ref) ? ref.length > 0 : typeof ref === 'string' && ref.length > 0
}

const MAX_MOTIVO = 200

interface CuerpoDeError {
  error?: { messages?: unknown; reason?: unknown }
}

const errorDelCuerpo = (error: WompiHttpError) => (error.cuerpo as CuerpoDeError | null | undefined)?.error

/** `error.messages` del cuerpo (campo -> lista de textos), o vacío si no viene o no es un objeto. */
function mensajesDe(error: WompiHttpError): Record<string, unknown> {
  const mensajes = errorDelCuerpo(error)?.messages
  if (!mensajes || typeof mensajes !== 'object' || Array.isArray(mensajes)) return {}
  return mensajes as Record<string, unknown>
}

const textosDe = (valor: unknown) =>
  (Array.isArray(valor) ? valor : [valor]).filter((t): t is string => typeof t === 'string' && t.length > 0)

const acotar = (texto: string, max: number) => (texto.length > max ? `${texto.slice(0, max - 1)}…` : texto)

/**
 * Texto que Wompi devuelve en un 4xx, para mostrárselo al operador (B-2524): `error.messages` (campo -> lista de
 * textos) o, en la forma `UNPROCESSABLE`, `error.reason` (B-2686). Solo cadenas, sin más cuerpo, acotado a 200
 * caracteres. Vacío si no es un rechazo definitivo o el cuerpo no trae texto: 5xx, timeouts y red siguen genéricos.
 */
export function motivoDeRechazo(error: unknown): string {
  if (!esRechazoDefinitivo(error)) return ''
  const partes: string[] = []
  for (const [campo, valor] of Object.entries(mensajesDe(error))) {
    const textos = textosDe(valor)
    if (textos.length > 0) partes.push(`${campo}: ${textos.join(' ')}`)
  }
  const razon = errorDelCuerpo(error)?.reason
  const motivo = partes.join('; ') || (typeof razon === 'string' ? razon : '')
  return acotar(motivo, MAX_MOTIVO)
}

/** Mensaje genérico hacia Saleor; en un 4xx se le añade el texto de Wompi (B-2524). El resto del error va solo al log. */
const MENSAJE_RECHAZO = 'Wompi rechazó la solicitud de reembolso'

const POR_IMPORTE =
  'Wompi rechazó el reembolso por el importe: supera lo que queda por reembolsar o ya hay un reembolso en curso para este pago.'
const SIN_DINERO = 'Esta solicitud no movió dinero.'
const SIN_DINERO_MIN = 'esta solicitud no movió dinero.'
const REVISA_ANTES = 'Antes de devolver a mano, revisa en el panel de Wompi si este pago ya tiene un reembolso.'
/** Tope total del `message` hacia Saleor. */
const MAX_MENSAJE = 512

const MEDIO_DESCONOCIDO: MedioConsultado = { veredicto: 'desconocido', desembolsada: false }

/** Soporte de Wompi para pedir una devolución a tarjeta de crédito (B-3445, caso 727096). */
const CANAL_SOPORTE_WOMPI = 'WhatsApp +57 322 280 4391 o su formulario'
const HORARIO_SOPORTE_WOMPI = 'días hábiles de 8 a.m. a 5 p.m.'
const PLAZO_DEVOLUCION_WOMPI = 'hasta 15 días hábiles'
const COLA_WOMPI = ' Texto de Wompi: '
const MAX_PSP = 64

/** `pspReference` saneado a [A-Za-z0-9_-] (dato externo que acaba en un mensaje); vacío -> frase genérica. */
function idDeTransaccion(pspReference?: string): string {
  const psp = (pspReference ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, MAX_PSP)
  return psp ? `el id de transacción ${psp}` : 'el id de transacción del pago'
}

/**
 * Rechazo por `transaction_id`. Wompi aún no activa las devoluciones automáticas a tarjeta de crédito (B-3445): se
 * pide al soporte, liquidado o no. Si el medio no está confirmado como crédito, se cubre también el débito.
 */
function mensajeNoAprobada(consulta: MedioConsultado, pspReference?: string): string {
  const id = idDeTransaccion(pspReference)
  if (consulta.veredicto === 'credito') {
    return `Wompi aún no tiene activas las devoluciones automáticas a tarjeta de crédito: ${SIN_DINERO_MIN} Pide la devolución al soporte de Wompi con ${id} (${CANAL_SOPORTE_WOMPI} de soporte, ${HORARIO_SOPORTE_WOMPI}). El dinero llega ${PLAZO_DEVOLUCION_WOMPI} después de que Wompi confirme. Cuando confirme, regístrala en el pedido como devolución manual.`
  }
  return `Wompi rechazó el reembolso y ${SIN_DINERO_MIN} Si se pagó con tarjeta de crédito, Wompi aún no tiene activas las devoluciones automáticas: pide la devolución a su soporte con ${id} (${CANAL_SOPORTE_WOMPI}, ${HORARIO_SOPORTE_WOMPI}; ${PLAZO_DEVOLUCION_WOMPI}) y regístrala luego en el pedido. Si fue con tarjeta débito, devuelve por transferencia; confírmalo antes en el panel de Wompi.`
}

/** Explicación + cola «Texto de Wompi»: el tope de 512 recorta solo el motivo, nunca la instrucción. */
function conMotivo(explicacion: string, motivo: string): string {
  const disponible = MAX_MENSAJE - explicacion.length - COLA_WOMPI.length
  return disponible > 0 ? `${explicacion}${COLA_WOMPI}${acotar(motivo, disponible)}` : acotar(explicacion, MAX_MENSAJE)
}

/**
 * Motivo legible de un rechazo definitivo al crear un reembolso (B-2686). Como `esReferenciaDuplicada`, un 422 se
 * clasifica por la CLAVE de `error.messages`, nunca por el texto. `consulta`: lo que vio la consulta previa del
 * medio; `pspReference`: id de la transacción de Wompi, para que el operador lo dé al soporte (B-3445).
 */
export function mensajeDeRechazoReembolso(
  error: WompiHttpError,
  consulta: MedioConsultado = MEDIO_DESCONOCIDO,
  pspReference?: string,
): string {
  const motivo = motivoDeRechazo(error)
  const mensajes = error.status === 422 ? mensajesDe(error) : {}
  if (textosDe(mensajes.transaction_id).length > 0) return conMotivo(mensajeNoAprobada(consulta, pspReference), motivo)
  if (textosDe(mensajes.amount_in_cents).length > 0) return conMotivo(`${POR_IMPORTE} ${SIN_DINERO} ${REVISA_ANTES}`, motivo)
  return motivo ? `${MENSAJE_RECHAZO}: ${motivo}` : MENSAJE_RECHAZO
}
