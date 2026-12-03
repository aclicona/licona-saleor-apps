import { z } from 'zod'

/**
 * Configuración de la App de facturación electrónica (Siigo) — B-440, parte 1.
 *
 * Regla de oro: **apagada por defecto**. La App solo se considera activa con el
 * literal exacto `FACTURACION_ACTIVA=true`; cualquier otra cosa (`TRUE`, `1`,
 * `si`, vacío, ausente) la deja apagada, y apagada arranca SIEMPRE, falte lo que
 * falte. Emitir una factura electrónica es irreversible ante la DIAN: el error
 * seguro es no emitir.
 *
 * Activa, en cambio, exige toda la configuración de Siigo: si falta o es inválida
 * alguna variable, `cargarConfig` lanza `ErrorDeConfiguracion` y el arranque se
 * aborta. El mensaje lista los NOMBRES de las variables, nunca sus valores (una
 * de ellas es la `access_key` de Siigo).
 *
 * Desde la parte 3 (B-2815), activa y completa EMITE facturas en Siigo al llegar
 * ORDER_FULLY_PAID (ver `lib/orquestar-emision.ts`). `SIIGO_ENVIAR_DIAN` (por
 * defecto apagado) decide si además se timbra ante la DIAN y se envía por correo.
 */

/** Valor exacto que enciende la facturación. */
export const VALOR_ACTIVA = 'true'

export const SIIGO_API_URL_POR_DEFECTO = 'https://api.siigo.com'

/** Credenciales de la API de Siigo. */
const VARIABLES_CREDENCIALES = ['SIIGO_USERNAME', 'SIIGO_ACCESS_KEY', 'SIIGO_PARTNER_ID'] as const

/**
 * Ids del catálogo de la cuenta de Siigo (tipo de comprobante, vendedor, forma
 * de pago, impuesto IVA). Son enteros que se consultan en la propia cuenta
 * (`GET /v1/document-types?type=FV`, `/v1/users`, `/v1/payment-types`, `/v1/taxes`).
 */
const VARIABLES_IDS_CATALOGO = [
  'SIIGO_DOCUMENTO_ID',
  'SIIGO_VENDEDOR_ID',
  'SIIGO_FORMA_PAGO_ID',
  'SIIGO_IMPUESTO_IVA_ID',
] as const

/** Código del producto «envío» creado en el catálogo de Siigo. */
const VARIABLES_CODIGOS = ['SIIGO_CODIGO_ENVIO'] as const

/**
 * Si `items[].price` de la factura va con IVA incluido (duda abierta nº 1 de
 * `providers/siigo/mapear-factura.ts`). Literal `true` o `false`, SIN valor por
 * defecto a propósito: depende de cómo estén configurados los productos en la
 * cuenta de Siigo y quien encienda la facturación tiene que decidirlo (parte 3).
 */
const VARIABLES_DECISIONES = ['SIIGO_PRECIOS_INCLUYEN_IVA'] as const

/**
 * Acceso a Saleor con el token de la App (leer el pedido y escribir la marca).
 * Se validan al arrancar para no descubrir su falta en el primer webhook pagado.
 * Ojo: el token lo entrega Saleor al instalar la App (`/api/register`), así que la
 * instalación se hace con la facturación apagada y se enciende después.
 */
const VARIABLES_SALEOR = ['SALEOR_API_URL', 'SALEOR_APP_TOKEN'] as const

/** Todas las variables obligatorias cuando la facturación está activa. */
export const VARIABLES_REQUERIDAS = [
  ...VARIABLES_CREDENCIALES,
  ...VARIABLES_IDS_CATALOGO,
  ...VARIABLES_CODIGOS,
  ...VARIABLES_DECISIONES,
  ...VARIABLES_SALEOR,
] as const

export interface ConfigSiigo {
  username: string
  accessKey: string
  partnerId: string
  apiUrl: string
  documentoId: number
  vendedorId: number
  formaPagoId: number
  impuestoIvaId: number
  codigoEnvio: string
  /** `items[].price` con IVA incluido (`SIIGO_PRECIOS_INCLUYEN_IVA`, obligatoria). */
  preciosIncluyenIva: boolean
  /** Si la factura se envía a la DIAN al crearla. Solo con el literal `true`. */
  enviarDian: boolean
}

export type ConfigFacturacion =
  | { activa: false; aviso?: string }
  | { activa: true; siigo: ConfigSiigo }

/** Configuración inválida con la facturación activa. Solo nombres de variables. */
export class ErrorDeConfiguracion extends Error {
  constructor(
    public readonly variables: readonly string[],
    contexto = 'FACTURACION_ACTIVA=true pero la configuración de Siigo está incompleta o es inválida.',
  ) {
    super(`${contexto} Revisar: ${variables.join(', ')}`)
    this.name = 'ErrorDeConfiguracion'
  }
}

const texto = z.string().trim().min(1)
const enteroPositivo = z.string().trim().regex(/^[1-9]\d*$/).transform(Number)
const urlHttps = z
  .string()
  .trim()
  .url()
  .refine((u) => u.startsWith('https://'))
  .transform((u) => u.replace(/\/+$/, ''))

const esquemaSiigo = z.object({
  SIIGO_USERNAME: texto,
  SIIGO_ACCESS_KEY: texto,
  SIIGO_PARTNER_ID: texto,
  SIIGO_API_URL: urlHttps,
  SIIGO_DOCUMENTO_ID: enteroPositivo,
  SIIGO_VENDEDOR_ID: enteroPositivo,
  SIIGO_FORMA_PAGO_ID: enteroPositivo,
  SIIGO_IMPUESTO_IVA_ID: enteroPositivo,
  SIIGO_CODIGO_ENVIO: texto,
  SALEOR_API_URL: texto,
  SALEOR_APP_TOKEN: texto,
  SIIGO_PRECIOS_INCLUYEN_IVA: z.enum(['true', 'false']).transform((v) => v === 'true'),
})

/** Vacío o solo espacios cuenta como ausente. */
function valor(env: NodeJS.ProcessEnv, nombre: string): string | undefined {
  const v = env[nombre]
  return v === undefined || v.trim() === '' ? undefined : v
}

/**
 * Lee la configuración del entorno.
 * @throws ErrorDeConfiguracion solo si `FACTURACION_ACTIVA=true` y falta o es inválida alguna variable.
 */
export function cargarConfig(env: NodeJS.ProcessEnv = process.env): ConfigFacturacion {
  const interruptor = env.FACTURACION_ACTIVA
  if (interruptor !== VALOR_ACTIVA) {
    const raro = interruptor !== undefined && !['', 'false'].includes(interruptor.trim())
    return raro
      ? {
          activa: false,
          aviso: `FACTURACION_ACTIVA tiene un valor distinto de "true"/"false": la facturación queda APAGADA (solo el literal "true" la enciende)`,
        }
      : { activa: false }
  }

  const entrada = {
    ...Object.fromEntries(VARIABLES_REQUERIDAS.map((n) => [n, valor(env, n)])),
    SIIGO_API_URL: valor(env, 'SIIGO_API_URL') ?? SIIGO_API_URL_POR_DEFECTO,
  }
  const resultado = esquemaSiigo.safeParse(entrada)
  if (!resultado.success) {
    // `path[0]` es el NOMBRE de la variable; `issue.message` no se usa porque
    // algunos mensajes de zod pueden citar el valor recibido.
    const variables = [...new Set(resultado.error.issues.map((i) => String(i.path[0])))]
    throw new ErrorDeConfiguracion(variables)
  }
  const d = resultado.data
  return {
    activa: true,
    siigo: {
      username: d.SIIGO_USERNAME,
      accessKey: d.SIIGO_ACCESS_KEY,
      partnerId: d.SIIGO_PARTNER_ID,
      apiUrl: d.SIIGO_API_URL,
      documentoId: d.SIIGO_DOCUMENTO_ID,
      vendedorId: d.SIIGO_VENDEDOR_ID,
      formaPagoId: d.SIIGO_FORMA_PAGO_ID,
      impuestoIvaId: d.SIIGO_IMPUESTO_IVA_ID,
      codigoEnvio: d.SIIGO_CODIGO_ENVIO,
      preciosIncluyenIva: d.SIIGO_PRECIOS_INCLUYEN_IVA,
      enviarDian: env.SIIGO_ENVIAR_DIAN === VALOR_ACTIVA,
    },
  }
}

const esquemaCredenciales = esquemaSiigo.pick({
  SIIGO_USERNAME: true,
  SIIGO_ACCESS_KEY: true,
  SIIGO_PARTNER_ID: true,
  SIIGO_API_URL: true,
})

/** Credenciales de la API de Siigo, sin el resto de la configuración. */
export type CredencialesEntorno = Pick<ConfigSiigo, 'username' | 'accessKey' | 'partnerId' | 'apiUrl'>

/**
 * Solo las credenciales de Siigo, para los scripts de operación de solo lectura
 * (`scripts/catalogos-siigo.ts`, la búsqueda del reconciliador, B-2816): no exige
 * `FACTURACION_ACTIVA` ni el catálogo, que es justo lo que esos scripts ayudan a
 * configurar.
 * @throws ErrorDeConfiguracion con los NOMBRES de las variables que faltan o son inválidas.
 */
export function credencialesSiigoDesdeEntorno(env: NodeJS.ProcessEnv = process.env): CredencialesEntorno {
  const resultado = esquemaCredenciales.safeParse({
    SIIGO_USERNAME: valor(env, 'SIIGO_USERNAME'),
    SIIGO_ACCESS_KEY: valor(env, 'SIIGO_ACCESS_KEY'),
    SIIGO_PARTNER_ID: valor(env, 'SIIGO_PARTNER_ID'),
    SIIGO_API_URL: valor(env, 'SIIGO_API_URL') ?? SIIGO_API_URL_POR_DEFECTO,
  })
  if (!resultado.success) {
    const variables = [...new Set(resultado.error.issues.map((i) => String(i.path[0])))]
    throw new ErrorDeConfiguracion(variables, 'Faltan o son inválidas las credenciales de Siigo.')
  }
  const d = resultado.data
  return { username: d.SIIGO_USERNAME, accessKey: d.SIIGO_ACCESS_KEY, partnerId: d.SIIGO_PARTNER_ID, apiUrl: d.SIIGO_API_URL }
}
