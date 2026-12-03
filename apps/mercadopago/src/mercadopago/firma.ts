/**
 * Verificación de la firma de las notificaciones (webhooks) de Mercado Pago (B-430 parte 2, B-2819).
 *
 * No confundir con `src/lib/firma.ts`, que verifica la firma JWS de Saleor. Función pura: la usará el endpoint
 * `/mercadopago-incoming` (parte 4, `webhooks/mercadopago-incoming.ts`).
 *
 * Algoritmo (fuente y fecha en `docs/mercadopago-estados.md` § Firma):
 *   1. La cabecera `x-signature` trae `ts=<ts>,v1=<hmac hex>`.
 *   2. Manifiesto: `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` — `data.id` es el de la QUERY de la URL
 *      notificada, en minúsculas si es alfanumérico.
 *   3. `v1` = HMAC-SHA256(clave secreta de la aplicación, manifiesto) en hexadecimal.
 *
 * Postura ante lo dudoso: rechazar. La doc permite omitir del manifiesto un valor que no llegó; aquí se exige que
 * lleguen los tres (`data.id`, `x-request-id`, `ts`): un manifiesto sin `data.id` sería una firma que no liga la
 * notificación a ningún pago. Aun así el cuerpo de una notificación válida NUNCA es la verdad: la parte 4 consulta
 * el pago con `GET /v1/payments/{id}` (ruling de Fable).
 *
 * La antigüedad de `ts` (repetición) no se comprueba aquí: la decide la parte 4 con el reloj inyectado (`ts` va en
 * milisegundos según la doc).
 *
 * Contrato para la parte 4: lo firmado es el `data.id` de la QUERY, no el del cuerpo. La consulta
 * `GET /v1/payments/{id}` debe usar ese `data.id` verificado, nunca el del cuerpo, que no está ligado a la firma.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

export const CABECERA_FIRMA = 'x-signature'
export const CABECERA_REQUEST_ID = 'x-request-id'

const SOLO_DIGITOS = /^\d+$/
const HEX_SHA256 = /^[0-9a-fA-F]{64}$/
/** Un `data.id` con `;` o `:` podría desplazar los campos del manifiesto: se rechaza. */
const SEPARADORES_DEL_MANIFIESTO = /[;:]/

export type MotivoFirmaInvalida =
  | 'SECRETO_AUSENTE'
  | 'CABECERA_AUSENTE'
  | 'CABECERA_MAL_FORMADA'
  | 'REQUEST_ID_AUSENTE'
  | 'DATA_ID_AUSENTE'
  | 'DATA_ID_INVALIDO'
  | 'FIRMA_NO_COINCIDE'

export type ResultadoFirma = { valido: true } | { valido: false; motivo: MotivoFirmaInvalida; detalle: string }

export interface DatosFirma {
  /** Valor crudo de la cabecera `x-signature`. */
  cabeceraFirma: unknown
  /** Valor crudo de la cabecera `x-request-id`. */
  requestId: unknown
  /** `data.id` de la query string de la notificación. */
  dataId: unknown
  /** Clave secreta de las notificaciones (`MERCADOPAGO_WEBHOOK_SECRET`). */
  secreto: string
}

const invalido = (motivo: MotivoFirmaInvalida, detalle: string): ResultadoFirma => ({ valido: false, motivo, detalle })

const textoNoVacio = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/**
 * Parsea `ts=…,v1=…`. Devuelve `null` si falta alguna de las dos partes, se repite, una parte no es `clave=valor`,
 * `ts` no son dígitos o `v1` no es un SHA-256 en hex. Claves desconocidas se ignoran (versiones futuras).
 */
export function parsearCabeceraFirma(valor: unknown): { ts: string; v1: string } | null {
  if (!textoNoVacio(valor)) return null
  const partes = new Map<string, string>()
  for (const parte of valor.split(',')) {
    const igual = parte.indexOf('=')
    if (igual <= 0) return null
    const clave = parte.slice(0, igual).trim()
    if (partes.has(clave)) return null
    partes.set(clave, parte.slice(igual + 1).trim())
  }
  const ts = partes.get('ts')
  const v1 = partes.get('v1')
  if (ts === undefined || v1 === undefined || !SOLO_DIGITOS.test(ts) || !HEX_SHA256.test(v1)) return null
  return { ts, v1 }
}

/** Manifiesto documentado. `data.id` va en minúsculas (no-op si es numérico). */
export function construirManifiesto(dataId: string, requestId: string, ts: string): string {
  return `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`
}

/** Compara digests hex en tiempo constante; longitudes distintas → false sin llamar a `timingSafeEqual` (lanzaría). */
function digestsIguales(recibidoHex: string, esperadoHex: string): boolean {
  const recibido = Buffer.from(recibidoHex.toLowerCase(), 'hex')
  const esperado = Buffer.from(esperadoHex, 'hex')
  if (recibido.length !== esperado.length) return false
  return timingSafeEqual(recibido, esperado)
}

export function verificarFirmaMercadoPago({ cabeceraFirma, requestId, dataId, secreto }: DatosFirma): ResultadoFirma {
  if (!textoNoVacio(secreto)) return invalido('SECRETO_AUSENTE', 'Clave secreta de notificaciones vacía')
  if (!textoNoVacio(cabeceraFirma)) return invalido('CABECERA_AUSENTE', `Sin cabecera ${CABECERA_FIRMA}`)
  const firma = parsearCabeceraFirma(cabeceraFirma)
  if (firma === null) return invalido('CABECERA_MAL_FORMADA', `${CABECERA_FIRMA} no tiene la forma ts=<dígitos>,v1=<hex 64>`)
  if (!textoNoVacio(requestId)) return invalido('REQUEST_ID_AUSENTE', `Sin cabecera ${CABECERA_REQUEST_ID}`)
  if (!textoNoVacio(dataId)) return invalido('DATA_ID_AUSENTE', 'Sin data.id en la query de la notificación')
  if (SEPARADORES_DEL_MANIFIESTO.test(dataId)) return invalido('DATA_ID_INVALIDO', 'data.id contiene separadores del manifiesto')

  const esperado = createHmac('sha256', secreto).update(construirManifiesto(dataId, requestId, firma.ts), 'utf8').digest('hex')
  if (!digestsIguales(firma.v1, esperado)) return invalido('FIRMA_NO_COINCIDE', 'La firma no corresponde a esta notificación')
  return { valido: true }
}
