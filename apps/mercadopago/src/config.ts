import { z } from 'zod'

/**
 * Configuración de la App de pagos Mercado Pago — B-430, parte 1.
 *
 * Regla de oro: **apagada por defecto**. La App solo se considera activa con el
 * literal exacto `MERCADOPAGO_ACTIVA=true`; cualquier otra cosa (`TRUE`, `1`,
 * `si`, vacío, ausente) la deja apagada, y apagada arranca SIEMPRE, falte lo que
 * falte. Cobrar dinero real es lo más delicado que hace una tienda: el error
 * seguro es no cobrar.
 *
 * Activa, en cambio, exige toda la configuración de Mercado Pago: si falta o es
 * inválida alguna variable, `cargarConfig` lanza `ErrorDeConfiguracion` y el
 * arranque se aborta. El mensaje lista los NOMBRES de las variables, nunca sus
 * valores (una de ellas es el access token de Mercado Pago).
 *
 * Con la App activa (parte 3, B-2820) TRANSACTION_INITIALIZE/PROCESS_SESSION ya crean y consultan
 * preferencias de Checkout Pro; desde la parte 5 (B-2822) también reembolsan, anulan y concilian
 * (`MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS`, opcional: 15 por defecto, 0 = apagada; se lee en `index.ts`). La
 * pasarela en el checkout sigue respondiendo «no disponible» hasta la parte 6. Activa exige además `APP_URL` y `STOREFRONT_URL` https (Mercado
 * Pago descarta las URLs http): si faltan o no lo son, el arranque se aborta nombrándolas.
 */

/** Valor exacto que enciende la App. */
export const VALOR_ACTIVA = 'true'

/** Todas las variables obligatorias cuando la App está activa. */
export const VARIABLES_REQUERIDAS = [
  'MERCADOPAGO_ACCESS_TOKEN',
  'MERCADOPAGO_WEBHOOK_SECRET',
  'MERCADOPAGO_PUBLIC_KEY',
  // B-2820 (M-2): notification_url y back_urls salen de aquí y Mercado Pago descarta en silencio las que no son
  // https. Se leen del entorno SIN el default `http://localhost:3004` de index.ts (que solo sirve al manifiesto).
  'APP_URL',
  'STOREFRONT_URL',
] as const

export interface ConfigMercadoPago {
  accessToken: string
  webhookSecret: string
  publicKey: string
  /** URL pública https de esta App, sin barra final (base de `notification_url`). */
  appUrl: string
  /** URL pública https del storefront, sin barra final (base de `back_urls`). */
  storefrontUrl: string
}

export type ConfigPagos =
  | { activa: false; aviso?: string }
  | { activa: true; mercadopago: ConfigMercadoPago }

/** Configuración inválida con la App activa. Solo nombres de variables. */
export class ErrorDeConfiguracion extends Error {
  constructor(public readonly variables: readonly string[]) {
    super(
      'MERCADOPAGO_ACTIVA=true pero la configuración de Mercado Pago está incompleta o es inválida. ' +
        `Revisar: ${variables.join(', ')}`,
    )
    this.name = 'ErrorDeConfiguracion'
  }
}

/** Sin espacios internos: un token o una clave pegados con un salto de línea son un error de copia. */
const credencial = z.string().trim().min(1).regex(/^\S+$/)

/** URL absoluta https; se devuelve sin barra final. */
const urlHttps = z
  .string()
  .trim()
  .refine((v) => URL.canParse(v) && new URL(v).protocol === 'https:')
  .transform((v) => v.replace(/\/+$/, ''))

const esquemaMercadoPago = z.object({
  MERCADOPAGO_ACCESS_TOKEN: credencial,
  MERCADOPAGO_WEBHOOK_SECRET: credencial,
  MERCADOPAGO_PUBLIC_KEY: credencial,
  APP_URL: urlHttps,
  STOREFRONT_URL: urlHttps,
})

/** Vacío o solo espacios cuenta como ausente. */
function valor(env: NodeJS.ProcessEnv, nombre: string): string | undefined {
  const v = env[nombre]
  return v === undefined || v.trim() === '' ? undefined : v
}

/**
 * Lee la configuración del entorno.
 * @throws ErrorDeConfiguracion solo si `MERCADOPAGO_ACTIVA=true` y falta o es inválida alguna variable.
 */
export function cargarConfig(env: NodeJS.ProcessEnv = process.env): ConfigPagos {
  const interruptor = env.MERCADOPAGO_ACTIVA
  if (interruptor !== VALOR_ACTIVA) {
    const raro = interruptor !== undefined && !['', 'false'].includes(interruptor.trim())
    return raro
      ? {
          activa: false,
          aviso: `MERCADOPAGO_ACTIVA tiene un valor distinto de "true"/"false": la App queda APAGADA (solo el literal "true" la enciende)`,
        }
      : { activa: false }
  }

  const entrada = Object.fromEntries(VARIABLES_REQUERIDAS.map((n) => [n, valor(env, n)]))
  const resultado = esquemaMercadoPago.safeParse(entrada)
  if (!resultado.success) {
    // `path[0]` es el NOMBRE de la variable; `issue.message` no se usa porque
    // algunos mensajes de zod pueden citar el valor recibido.
    const variables = [...new Set(resultado.error.issues.map((i) => String(i.path[0])))]
    throw new ErrorDeConfiguracion(variables)
  }
  const d = resultado.data
  return {
    activa: true,
    mercadopago: {
      accessToken: d.MERCADOPAGO_ACCESS_TOKEN,
      webhookSecret: d.MERCADOPAGO_WEBHOOK_SECRET,
      publicKey: d.MERCADOPAGO_PUBLIC_KEY,
      appUrl: d.APP_URL,
      storefrontUrl: d.STOREFRONT_URL,
    },
  }
}
