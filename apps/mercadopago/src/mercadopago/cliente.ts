/**
 * Cliente HTTP propio de la API de Mercado Pago (B-430 parte 2, B-2819). Sin SDK (ruling de Fable): son cinco
 * llamadas y el patrón ya probado de `apps/wompi` (`fetchWompi`: timeout propio + plazo externo) basta, sin
 * dependencias ni lock nuevos.
 *
 * ÚNICO módulo de `src/` autorizado a hacer red (`sin-red.test.ts`). En la parte 2 ningún handler lo importa: la
 * App sigue apagada; lo conectan las partes 3-5.
 *
 * Endpoints, campos y fuentes oficiales (con fecha de consulta) en `docs/mercadopago-estados.md`.
 *
 * Reglas:
 * - `fetch` inyectable (`fetchFn`) para los dobles de prueba.
 * - Cada petición: timeout propio de 15 s combinado con el `plazo` externo opcional (`crearPlazo().signal`).
 * - Toda escritura lleva `X-Idempotency-Key`, obligatoria y elegida por quien llama (determinista por operación,
 *   para que un reintento no duplique un reembolso). La doc solo la documenta (obligatoria) en reembolsos; en
 *   preferencias y cancelación se envía igual, pero que MP la respete ahí está SIN VERIFICAR: la parte 3 no puede
 *   apoyarse en ella para no duplicar preferencias (debe buscar por `external_reference`).
 * - Importes: COP en pesos enteros (`pesosCop`), nunca centavos.
 * - El access token solo viaja en `Authorization`; nunca en URLs, mensajes ni cuerpos de error.
 * - Una respuesta 2xx se valida con zod; lo que no cuadra lanza `MercadoPagoRespuestaInvalida`.
 */

import { z } from 'zod'
import { pesosCop } from '../lib/money.js'
import { MercadoPagoBusquedaIncompleta, MercadoPagoHttpError, MercadoPagoRespuestaInvalida, MercadoPagoSinRespuesta } from './error.js'

export const URL_API_MERCADOPAGO = 'https://api.mercadopago.com'

/** Timeout por petición, como `TIMEOUT_WOMPI_MS` (B-996). */
export const TIMEOUT_MERCADOPAGO_MS = 15_000

const CENSURA = '[REDACTADO]'

const ID_PAGO = /^\d{1,30}$/

/** `external_reference`: máx. 64 caracteres, solo letras, números, `-` y `_` (referencia de crear preferencia). */
const REFERENCIA_EXTERNA = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Tipos de pago que Checkout Pro no ofrece (`payment_methods.excluded_payment_types`): los pagos en efectivo
 * (`ticket` = Efecty y similares; `atm` = pago en cajero). Decisión de Andrés (B-2824, 2026-12-04): fuera al inicio,
 * porque un pago en efectivo puede quedar `pending` días tras vencer la preferencia y complica evitar cobros dobles.
 * PSE (`bank_transfer`) y las tarjetas siguen disponibles.
 */
export const TIPOS_DE_PAGO_EXCLUIDOS: readonly string[] = Object.freeze(['ticket', 'atm'])

/** Colombia no tiene horario de verano: el desfase es fijo. */
const DESFASE_COLOMBIA_MS = -5 * 60 * 60 * 1000

/** Lo único que el cliente necesita de `fetch`: el global cumple esta firma y un doble de prueba también. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface MercadoPagoConfig {
  accessToken: string
  /** Doble de prueba. Por defecto, el `fetch` global. */
  fetchFn?: FetchFn
  /** Timeout propio por petición. Solo para pruebas (`AbortSignal.timeout` no obedece a los relojes falsos). */
  timeoutMs?: number
}

export interface ParamsPreferencia {
  /** Liga la preferencia y sus pagos a la transacción de Saleor (`lib/referencia.ts`). */
  referenciaExterna: string
  titulo: string
  importe: unknown
  moneda: unknown
  urlNotificacion: string
  /** Si viene, se envía con `auto_return: 'approved'`. */
  urlsRetorno?: { success: string; failure: string; pending: string }
  /** Fin de vigencia de la preferencia (`expiration_date_to`). */
  expiraEn: Date
  claveIdempotencia: string
}

export interface ParamsReembolso {
  claveIdempotencia: string
  /** Sin importe: reembolso total. Con importe: parcial, en pesos COP enteros. */
  importe?: unknown
  moneda?: unknown
}

/**
 * El `init_point` es el enlace al que se manda al comprador: solo `https:` y solo dominios de Mercado Pago
 * (`mercadopago.com`, `mercadopago.com.co` y sus subdominios; los ejemplos oficiales usan `www.mercadopago.com` y
 * `sandbox.mercadopago.com`). Otro destino es una respuesta inválida (B-2820, L-1).
 */
const HOST_MERCADOPAGO = /(^|\.)mercadopago\.com(\.co)?$/

export function esUrlDeMercadoPago(url: string): boolean {
  if (!URL.canParse(url)) return false
  const u = new URL(url)
  return u.protocol === 'https:' && HOST_MERCADOPAGO.test(u.hostname)
}

const esquemaPreferencia = z
  // `sandbox_init_point` no se lee: la doc dice que no se use y que las pruebas también van por `init_point`.
  .object({ id: z.string().min(1), init_point: z.string().refine(esUrlDeMercadoPago) })
  .passthrough()

const esquemaPago = z
  .object({
    id: z.number().int(),
    status: z.string().min(1),
    status_detail: z.string().nullish(),
    external_reference: z.string().nullish(),
    transaction_amount: z.number().nullish(),
    transaction_amount_refunded: z.number().nullish(),
    currency_id: z.string().nullish(),
    // Parte 5 (B-2822): el medio decide si el reembolso se pide por API (`lib/medio-reembolsable.ts`).
    payment_type_id: z.string().nullish(),
    payment_method_id: z.string().nullish(),
  })
  .passthrough()

const esquemaReembolso = z
  .object({
    id: z.number().int(),
    status: z.string().nullish(),
    amount: z.number().nullish(),
    payment_id: z.number().nullish(),
    date_created: z.string().nullish(),
  })
  .passthrough()

/** `GET /v1/payments/{id}/refunds`: [NV] la referencia muestra un objeto en su ejemplo; se exige un array. */
const esquemaListaReembolsos = z.array(esquemaReembolso)

const esquemaBusqueda = z
  .object({ results: z.array(z.unknown()), paging: z.object({ total: z.number().int().nonnegative() }).passthrough().optional() })
  .passthrough()

export type PreferenciaMercadoPago = z.infer<typeof esquemaPreferencia>
export type PagoMercadoPago = z.infer<typeof esquemaPago>
export type ReembolsoMercadoPago = z.infer<typeof esquemaReembolso>

/**
 * `expiration_date_to` en la forma del ejemplo oficial (`2022-11-17T09:37:52.000-04:00`): ISO 8601 con milisegundos
 * y desfase explícito, aquí la hora de Colombia (`-05:00`).
 */
export function formatearFechaMercadoPago(fecha: Date): string {
  if (Number.isNaN(fecha.getTime())) throw new RangeError('Fecha inválida para Mercado Pago')
  return new Date(fecha.getTime() + DESFASE_COLOMBIA_MS).toISOString().replace(/Z$/, '-05:00')
}

function validarReferencia(referencia: unknown): string {
  if (typeof referencia !== 'string' || !REFERENCIA_EXTERNA.test(referencia)) {
    throw new TypeError('Referencia externa inválida: 1-64 caracteres, solo letras, números, - y _')
  }
  return referencia
}

/** MP descarta en silencio las `notification_url`/`back_urls` que no son HTTPS: se rechazan antes de enviarlas. */
function validarHttps(url: unknown, campo: string): string {
  if (typeof url !== 'string' || !URL.canParse(url) || new URL(url).protocol !== 'https:') {
    throw new TypeError(`${campo} debe ser una URL https`)
  }
  return url
}

function validarIdPago(id: unknown): string {
  const texto = typeof id === 'number' ? String(id) : id
  if (typeof texto !== 'string' || !ID_PAGO.test(texto)) throw new TypeError('id de pago inválido: debe ser un entero positivo')
  return texto
}

/** Ids de preferencia observados: `<collector>-<uuid>`. Solo el alfabeto que no altera la ruta. */
const ID_PREFERENCIA = /^[A-Za-z0-9_-]{1,128}$/

function validarIdPreferencia(id: unknown): string {
  if (typeof id !== 'string' || !ID_PREFERENCIA.test(id)) throw new TypeError('id de preferencia inválido')
  return id
}

function validarClave(clave: unknown): string {
  if (typeof clave !== 'string' || clave.trim() === '') throw new TypeError('Falta la clave de idempotencia')
  return clave
}

export class MercadoPagoClient {
  private readonly accessToken: string
  private readonly fetchFn: FetchFn
  private readonly timeoutMs: number

  constructor(config: MercadoPagoConfig) {
    if (typeof config.accessToken !== 'string' || config.accessToken.trim() === '') {
      throw new TypeError('Falta el access token de Mercado Pago')
    }
    this.accessToken = config.accessToken
    this.fetchFn = config.fetchFn ?? fetch
    this.timeoutMs = config.timeoutMs ?? TIMEOUT_MERCADOPAGO_MS
  }

  async crearPreferencia(params: ParamsPreferencia, plazo?: AbortSignal): Promise<PreferenciaMercadoPago> {
    const clave = validarClave(params.claveIdempotencia)
    const unitPrice = pesosCop(params.importe, params.moneda)
    const retorno = params.urlsRetorno
    const cuerpo = {
      items: [{ title: params.titulo, quantity: 1, unit_price: unitPrice, currency_id: 'COP' }],
      external_reference: validarReferencia(params.referenciaExterna),
      notification_url: validarHttps(params.urlNotificacion, 'notification_url'),
      ...(retorno
        ? {
            back_urls: {
              success: validarHttps(retorno.success, 'back_urls.success'),
              failure: validarHttps(retorno.failure, 'back_urls.failure'),
              pending: validarHttps(retorno.pending, 'back_urls.pending'),
            },
            auto_return: 'approved',
          }
        : {}),
      expires: true,
      expiration_date_to: formatearFechaMercadoPago(params.expiraEn),
      payment_methods: { excluded_payment_types: TIPOS_DE_PAGO_EXCLUIDOS.map((id) => ({ id })) },
    }
    const json = await this.peticion('/checkout/preferences', { method: 'POST', cuerpo, clave }, plazo)
    return this.validar(esquemaPreferencia, json, 'preferencia')
  }

  /**
   * Preferencia por id (`GET /checkout/preferences/{id}`, REF`get-preference/get.md`, consultado el 2026-12-03). La usa
   * `transaction-process` para devolver el MISMO `init_point` cuando el comprador puede reintentar.
   */
  async obtenerPreferencia(id: string, plazo?: AbortSignal): Promise<PreferenciaMercadoPago> {
    const json = await this.peticion(`/checkout/preferences/${validarIdPreferencia(id)}`, { method: 'GET' }, plazo)
    return this.validar(esquemaPreferencia, json, 'preferencia')
  }

  /**
   * Vence una preferencia (parte 5, B-2822, M1): `PUT /checkout/preferences/{id}` con `expires: true` y
   * `expiration_date_to` = `venceEn`, un instante ya pasado. Dos usos: la anulación (B-2846: pasa el `date_created` del
   * primer pago, estable entre reintentos de la misma clave, o `ahora` si no lo hay) y la guardia de segundo cobro
   * (B-3070: pasa `ahora` − 60 s, sin ser anterior a la transacción, antes de crear otra preferencia; un reintento del
   * webhook puede repetir la clave con otro `venceEn`) (REF`update-preference/put.md`, consultado el 2026-12-03: ambos campos documentados;
   * solo se documentan errores 400). **[NV]** que una preferencia vencida así deje de admitir pagos nuevos (la doc no
   * lo dice) y que MP respete `X-Idempotency-Key` aquí (no figura en esa página; se envía igual, es inocuo).
   */
  async vencerPreferencia(id: string, params: { venceEn: Date; claveIdempotencia: string }, plazo?: AbortSignal): Promise<PreferenciaMercadoPago> {
    const ruta = `/checkout/preferences/${validarIdPreferencia(id)}`
    const clave = validarClave(params.claveIdempotencia)
    const cuerpo = { expires: true, expiration_date_to: formatearFechaMercadoPago(params.venceEn) }
    const json = await this.peticion(ruta, { method: 'PUT', cuerpo, clave }, plazo)
    return this.validar(esquemaPreferencia, json, 'preferencia')
  }

  async obtenerPago(id: string | number, plazo?: AbortSignal): Promise<PagoMercadoPago> {
    const json = await this.peticion(`/v1/payments/${validarIdPago(id)}`, { method: 'GET' }, plazo)
    return this.validar(esquemaPago, json, 'pago')
  }

  /**
   * Pagos con esa `external_reference`, más recientes primero. Como `findTransactionsByReference` de wompi (B-1095),
   * se vuelve a filtrar aquí por referencia EXACTA y se descartan filas mal formadas: si MP ignorara el filtro, el
   * primer resultado sería el pago de otro comprador. Lanza si `results` no es un array: el vacío tiene que ser una
   * afirmación de MP, no un cuerpo raro.
   *
   * Sin `limit`/`offset`: la referencia oficial no los lista como parámetros. En su lugar, si `paging.total` dice que
   * hay más pagos de los recibidos, lanza `MercadoPagoRespuestaInvalida`: una página incompleta podría esconder el
   * pago aprobado. La búsqueda solo cubre pagos de los últimos 12 meses (doc). Consecuencia para la parte 5: una
   * referencia con más pagos que una página (≈30 según los ejemplos de SDK; un bot reintentando) hará lanzar esta
   * búsqueda SIEMPRE; tratarlo como revisión humana, no como reintento infinito.
   *
   * Una fila con ESTA referencia que no tiene la forma documentada lanza (podría ser el pago aprobado: descartarla
   * convertiría «no la entiendo» en «no hay pago»). Las filas de otras referencias se descartan.
   */
  async buscarPagosPorReferencia(referencia: string, plazo?: AbortSignal): Promise<PagoMercadoPago[]> {
    const qs = new URLSearchParams({ external_reference: validarReferencia(referencia), sort: 'date_created', criteria: 'desc' })
    const json = await this.peticion(`/v1/payments/search?${qs}`, { method: 'GET' }, plazo)
    const { results, paging } = this.validar(esquemaBusqueda, json, 'búsqueda de pagos')
    if (paging && paging.total > results.length) {
      throw new MercadoPagoBusquedaIncompleta('Mercado Pago devolvió una búsqueda de pagos incompleta (más de una página)')
    }
    const propias = results.filter(
      (fila) => typeof fila === 'object' && fila !== null && (fila as { external_reference?: unknown }).external_reference === referencia,
    )
    return propias.map((fila) => this.validar(esquemaPago, fila, 'pago de la búsqueda'))
  }

  async reembolsar(id: string | number, params: ParamsReembolso, plazo?: AbortSignal): Promise<ReembolsoMercadoPago> {
    const ruta = `/v1/payments/${validarIdPago(id)}/refunds`
    const clave = validarClave(params.claveIdempotencia)
    const cuerpo = params.importe === undefined ? {} : { amount: pesosCop(params.importe, params.moneda) }
    const json = await this.peticion(ruta, { method: 'POST', cuerpo, clave }, plazo)
    return this.validar(esquemaReembolso, json, 'reembolso')
  }

  /**
   * Reembolsos de un pago (`GET /v1/payments/{id}/refunds`, REF`get-refunds/get.md`, consultado el 2026-12-03). La usa la
   * conciliación de reembolsos pendientes (parte 5, B-2822). La forma de la respuesta es [NV]: el ejemplo oficial
   * muestra un objeto, no un array. Se exige un array de reembolsos con `id`; cualquier otra cosa lanza
   * `MercadoPagoRespuestaInvalida` (la conciliación lo deja para revisión humana, nunca lo lee como «sin reembolsos»).
   */
  async listarReembolsos(id: string | number, plazo?: AbortSignal): Promise<ReembolsoMercadoPago[]> {
    const json = await this.peticion(`/v1/payments/${validarIdPago(id)}/refunds`, { method: 'GET' }, plazo)
    return this.validar(esquemaListaReembolsos, json, 'listado de reembolsos')
  }

  /**
   * Cancela un pago aún no aprobado. La guía de Checkout Pro lo admite en `pending` e `in_process`; la referencia de la
   * API añade `authorized`. Quien llama decide con el estado leído antes; MP rechaza el resto con un 4xx.
   */
  async cancelar(id: string | number, params: { claveIdempotencia: string }, plazo?: AbortSignal): Promise<PagoMercadoPago> {
    const ruta = `/v1/payments/${validarIdPago(id)}`
    const clave = validarClave(params.claveIdempotencia)
    const json = await this.peticion(ruta, { method: 'PUT', cuerpo: { status: 'cancelled' }, clave }, plazo)
    return this.validar(esquemaPago, json, 'pago')
  }

  private async peticion(
    ruta: string,
    { method, cuerpo, clave }: { method: 'GET' | 'POST' | 'PUT'; cuerpo?: unknown; clave?: string },
    plazo?: AbortSignal,
  ): Promise<unknown> {
    const propio = AbortSignal.timeout(this.timeoutMs)
    const signal = plazo ? AbortSignal.any([propio, plazo]) : propio
    const headers: Record<string, string> = { Authorization: `Bearer ${this.accessToken}` }
    if (cuerpo !== undefined) headers['Content-Type'] = 'application/json'
    if (clave !== undefined) headers['X-Idempotency-Key'] = clave
    const operacion = `${method} ${ruta.split('?')[0]}`

    let res: Response
    try {
      res = await this.fetchFn(`${URL_API_MERCADOPAGO}${ruta}`, {
        method,
        headers,
        ...(cuerpo === undefined ? {} : { body: JSON.stringify(cuerpo) }),
        // Una API de pagos no redirige: no depender de que el runtime quite `Authorization` al cambiar de origen.
        redirect: 'error',
        signal,
      })
    } catch {
      // Sin `cause` ni el texto original: no sabemos qué lleva. Solo si se abortó.
      throw new MercadoPagoSinRespuesta(`Mercado Pago sin respuesta: ${operacion}`, signal.aborted)
    }

    const json: unknown = await res.json().catch(() => {
      // Cortado mientras llegaba el cuerpo: estado desconocido, igual que sin respuesta.
      if (signal.aborted) throw new MercadoPagoSinRespuesta(`Mercado Pago sin respuesta: ${operacion}`, true)
      return undefined
    })
    if (!res.ok) throw new MercadoPagoHttpError(`Mercado Pago ${res.status}: ${operacion}`, res.status, this.censurar(json))
    if (json === undefined) throw new MercadoPagoRespuestaInvalida(`Mercado Pago respondió sin JSON: ${operacion}`)
    return json
  }

  private validar<T extends z.ZodTypeAny>(esquema: T, json: unknown, que: string): z.infer<T> {
    const r = esquema.safeParse(json)
    if (!r.success) throw new MercadoPagoRespuestaInvalida(`Mercado Pago devolvió un ${que} sin la forma documentada`)
    return r.data as z.infer<T>
  }

  /** Copia del cuerpo de error sin el access token, por si MP lo devolviera en un mensaje. */
  private censurar(cuerpo: unknown): unknown {
    if (cuerpo === undefined) return undefined
    return JSON.parse(JSON.stringify(cuerpo).split(this.accessToken).join(CENSURA)) as unknown
  }
}
