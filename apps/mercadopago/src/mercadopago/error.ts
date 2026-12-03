/**
 * Errores tipados del cliente de Mercado Pago (B-430 parte 2, B-2819).
 *
 * Tres clases, porque piden decisiones distintas en las partes 3-5 (como `WompiHttpError`, B-1057):
 * - `MercadoPagoHttpError`: MP respondió no-2xx. Un 4xx (salvo 408/429) es un rechazo cierto: la petición no se
 *   procesó. Un 5xx NO es un rechazo: el estado queda desconocido.
 * - `MercadoPagoSinRespuesta`: red, timeout o plazo agotado. Estado desconocido; nunca se traduce en fallo final.
 * - `MercadoPagoRespuestaInvalida`: 2xx con un cuerpo que no tiene la forma documentada. Tampoco es un rechazo.
 *
 * Ningún mensaje ni `cuerpo` lleva el access token: el cliente lo censura antes de construir el error, y
 * `MercadoPagoSinRespuesta` no guarda el error original (`cause`), cuyo texto no controlamos.
 */

export class MercadoPagoHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Cuerpo JSON de la respuesta de error, ya censurado. Dato externo sin validar: solo para clasificar. */
    readonly cuerpo?: unknown,
  ) {
    super(message)
    this.name = 'MercadoPagoHttpError'
  }
}

export class MercadoPagoSinRespuesta extends Error {
  constructor(
    message: string,
    /** `true` si la corta el timeout propio o el plazo externo. */
    readonly abortada: boolean,
  ) {
    super(message)
    this.name = 'MercadoPagoSinRespuesta'
  }
}

export class MercadoPagoRespuestaInvalida extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MercadoPagoRespuestaInvalida'
  }
}

/** 408/429 piden reintento: no son un rechazo definitivo. */
const ESTADOS_4XX_REINTENTABLES = new Set([408, 429])

/** ¿Es un 4xx con el que MP rechaza la petición sin procesarla? */
export function esRechazoDefinitivo(error: unknown): error is MercadoPagoHttpError {
  return (
    error instanceof MercadoPagoHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    !ESTADOS_4XX_REINTENTABLES.has(error.status)
  )
}
