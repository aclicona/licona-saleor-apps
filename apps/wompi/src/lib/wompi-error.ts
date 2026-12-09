import { descripcionMedio, type MedioConsultado } from './medio-reembolsable.js'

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

const SI_ERA_DEBITO =
  'Si se pagó con tarjeta débito, Wompi no lo reembolsa: confírmalo en el panel de Wompi antes de devolver a mano.'
const POR_IMPORTE =
  'Wompi rechazó el reembolso por el importe: supera lo que queda por reembolsar o ya hay un reembolso en curso para este pago.'
/** Wompi no rechaza por «no liquidado» a un pago ya desembolsado: el motivo es otro y lo resuelve su soporte. */
const GESTIONA_CON_WOMPI =
  'Gestiónalo con el soporte de Wompi o devuelve el dinero por fuera y regístralo en el pedido.'
const SIN_DINERO = 'Esta solicitud no movió dinero.'
const REVISA_ANTES = 'Antes de devolver a mano, revisa en el panel de Wompi si este pago ya tiene un reembolso.'
/** Tope total del `message` hacia Saleor. */
const MAX_MENSAJE = 512

const MEDIO_DESCONOCIDO: MedioConsultado = { veredicto: 'desconocido', desembolsada: false }

/** Rechazo por `transaction_id` («la transacción no está aprobada»): el texto depende del medio y de si Wompi ya liquidó. */
function mensajeNoAprobada(consulta: MedioConsultado): string {
  const medio = descripcionMedio(consulta)
  const debito = consulta.veredicto === 'credito' ? '' : ` ${SI_ERA_DEBITO}`
  if (consulta.desembolsada) {
    const de = medio ? ` con ${medio}` : ''
    return `Wompi no aceptó el reembolso de este pago${de}, aunque ya está liquidado. ${GESTIONA_CON_WOMPI}${debito} ${SIN_DINERO}`
  }
  const de = medio ? ` de este pago con ${medio}` : ' del pago'
  return `Wompi rechazó el reembolso${de}: aún no está liquidado por Wompi (puede tardar hasta 3 días hábiles desde la compra). Reintenta más adelante.${debito} ${SIN_DINERO}`
}

/**
 * Motivo legible de un rechazo definitivo al crear un reembolso (B-2686). Como `esReferenciaDuplicada`, un 422 se
 * clasifica por la CLAVE de `error.messages`, nunca por el texto. `consulta`: lo que vio la consulta previa del
 * medio (crédito/desconocido, marca, liquidada o no); si no es crédito confirmado se avisa de que un débito no se reembolsa.
 */
export function mensajeDeRechazoReembolso(error: WompiHttpError, consulta: MedioConsultado = MEDIO_DESCONOCIDO): string {
  const motivo = motivoDeRechazo(error)
  const mensajes = error.status === 422 ? mensajesDe(error) : {}
  const traducido = (explicacion: string) => acotar(`${explicacion} Texto de Wompi: ${motivo}`, MAX_MENSAJE)
  if (textosDe(mensajes.transaction_id).length > 0) return traducido(mensajeNoAprobada(consulta))
  if (textosDe(mensajes.amount_in_cents).length > 0) return traducido(`${POR_IMPORTE} ${SIN_DINERO} ${REVISA_ANTES}`)
  return motivo ? `${MENSAJE_RECHAZO}: ${motivo}` : MENSAJE_RECHAZO
}
