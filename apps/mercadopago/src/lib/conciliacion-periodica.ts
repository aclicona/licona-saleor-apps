/**
 * Disparador periódico EN PROCESO de la conciliación de Mercado Pago (B-430 parte 5, B-2822).
 *
 * Calca `apps/wompi/src/lib/conciliacion-periodica.ts` (B-412: decisión de Andrés del 2026-10-07 + ruling de Fable):
 * un temporizador dentro de la App, sin servicio ni cron nuevos. Corre solo mientras el servicio vive y con la App
 * encendida (`MERCADOPAGO_ACTIVA=true`); la conciliación es idempotente (Saleor deduplica), así que con varias réplicas
 * las corridas se duplican sin dañar nada.
 *
 * Diferencias con wompi: no hay endpoint HTTP de conciliación (menos superficie; se añadirá si hace falta), así que
 * no hace falta un candado compartido: el siguiente tick se arma al TERMINAR la corrida y nunca hay dos a la vez en el
 * proceso. Se desactiva con `MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS=0`.
 *
 * Todo entra por `deps` para probarlo con relojes falsos y sin red.
 */

export const INTERVALO_POR_DEFECTO_MIN = 15
export const INTERVALO_MAXIMO_MIN = 24 * 60
/** Margen tras el arranque para que la App termine de levantar antes de la primera corrida. */
export const RETRASO_INICIAL_MS = 30_000

export const VARIABLE_INTERVALO = 'MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS'

/**
 * Intervalo en minutos. Ausente → 15; `0` exacto → 0 (apagado); inválido (no entero, negativo, > 1440) → 15 con un
 * aviso que nombra el valor (no es un secreto). Nunca lanza: una errata no tumba una App de pagos.
 */
export function intervaloDeConciliacion(env: NodeJS.ProcessEnv = process.env): { minutos: number; aviso: string | null } {
  const crudo = env[VARIABLE_INTERVALO]
  if (crudo === undefined || crudo.trim() === '') return { minutos: INTERVALO_POR_DEFECTO_MIN, aviso: null }
  const texto = crudo.trim()
  const n = Number(texto)
  if (/^\d+$/.test(texto) && n <= INTERVALO_MAXIMO_MIN) return { minutos: n, aviso: null }
  return {
    minutos: INTERVALO_POR_DEFECTO_MIN,
    aviso: `${VARIABLE_INTERVALO}="${crudo}" no es válido (entero entre 0 y ${INTERVALO_MAXIMO_MIN}; 0 = apagado). Se usan ${INTERVALO_POR_DEFECTO_MIN} min`,
  }
}

export interface LogProgramador {
  warn(obj: object, msg: string): void
  error(obj: object, msg: string): void
}

export interface ProgramadorConciliacion {
  detener(): void
  enCurso(): boolean
}

export function programarConciliacionPeriodica(deps: {
  conciliar: () => Promise<unknown>
  /** ¿Hay `SALEOR_API_URL` y `SALEOR_APP_TOKEN`? Sin ellos no hay a quién reportar. */
  registrada: () => boolean
  intervaloMs: number
  retrasoInicialMs: number
  log: LogProgramador
}): ProgramadorConciliacion {
  const { conciliar, registrada, intervaloMs, retrasoInicialMs, log } = deps
  let temporizador: NodeJS.Timeout | undefined
  let detenido = false
  let corriendo = false

  function armar(retrasoMs: number): void {
    if (detenido) return
    temporizador = setTimeout(() => void tick(), retrasoMs)
    temporizador.unref()
  }

  async function tick(): Promise<void> {
    corriendo = true
    try {
      if (registrada()) await conciliar()
      else log.warn({}, 'Conciliación periódica: la App no está registrada en Saleor; se salta esta corrida')
    } catch (err) {
      log.error({ tipo: err instanceof Error ? err.name : typeof err }, 'Conciliación periódica: la corrida lanzó una excepción; se re-arma igual')
    } finally {
      corriendo = false
    }
    armar(intervaloMs)
  }

  armar(retrasoInicialMs)

  return {
    detener() {
      detenido = true
      if (temporizador) clearTimeout(temporizador)
    },
    enCurso: () => corriendo,
  }
}
