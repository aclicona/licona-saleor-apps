import { createHash } from 'node:crypto'
import { WompiHttpError } from './wompi-error.js'
import { etiquetaReembolso } from './etiqueta-reembolso.js'

const WOMPI_SANDBOX_URL = 'https://sandbox.wompi.co/v1'
const WOMPI_PROD_URL = 'https://production.wompi.co/v1'

export interface WompiConfig {
  publicKey: string
  privateKey: string
  integrityKey: string
  sandboxMode?: boolean
}

export interface CreateTransactionParams {
  amountInCents: number
  currency: 'COP'
  customerEmail: string
  reference: string
  redirectUrl: string
  acceptanceToken: string
  /** Solo PSE (B-2451): Wompi lo exige a nivel de transacción. */
  customerData?: { phone_number: string; full_name: string }
  paymentMethod?: {
    type: string
    // NEQUI
    phone_number?: string
    // PSE: entero 0 (natural) / 1 (jurídica). BANCOLOMBIA_TRANSFER: string "PERSON".
    user_type?: string | number
    payment_description?: string
    // PSE only
    user_legal_id_type?: string
    user_legal_id?: string
    financial_institution_code?: string
    // CARD
    installments?: number
    token?: string
  }
}

export interface WompiRefund {
  id: number | string
  transaction_id: string
  status: 'PENDING' | 'APPROVED' | 'DECLINED' | 'ERROR' | string
  amount_in_cents: number
  status_message?: string | null
  created_at?: string
}

export interface WompiTransaction {
  id: string
  status: 'PENDING' | 'APPROVED' | 'DECLINED' | 'VOIDED' | 'ERROR'
  reference: string
  amount_in_cents: number
  currency: string
  payment_method_type: string
  redirect_url?: string
  /**
   * PSE/BANCOLOMBIA_TRANSFER: `extra.async_payment_url` solo aparece al consultar, segundos después de crear.
   * Tarjeta: `extra.card_type` (`CREDIT`/`DEBIT`) distingue crédito de débito (B-2686; campo tomado del plan, la
   * página de reembolsos de Wompi no lo documenta). Datos externos sin validar.
   */
  payment_method?: { extra?: { async_payment_url?: unknown; card_type?: unknown } }
  /**
   * Desembolso de Wompi al comercio; `null` mientras no se liquida (visto en producción el 2026-11-25, B-2452).
   * Dato externo sin validar: solo informativo.
   */
  disbursement?: unknown
  created_at?: string
  /**
   * Solo en `GET /transactions/{id}` (B-1097). Dato externo sin validar: leer SIEMPRE con `refundsEmbebidos`
   * (`refunds-embebidos.ts`), que descarta los items mal formados.
   */
  refunds?: unknown
}

/** Tope de páginas por consulta de conciliación: acota la corrida si el API pagina sin fin. */
const MAX_PAGINAS_LISTADO = 20
const TAM_PAGINA_LISTADO = 100

/**
 * Timeout por petición a Wompi (B-996). Sin él, un GET colgado deja el candado de la conciliación
 * (B-412, compartido con el endpoint HTTP) tomado ~300 s (default de undici) y los handlers síncronos
 * ante Saleor sin responder a tiempo. En `listTransactions` aplica a cada página.
 */
export const TIMEOUT_WOMPI_MS = 15_000

export class WompiClient {
  private baseUrl: string

  constructor(private config: WompiConfig) {
    this.baseUrl = config.sandboxMode === false ? WOMPI_PROD_URL : WOMPI_SANDBOX_URL
  }

  /**
   * `plazo` (opcional) es una señal externa, p. ej. el plazo global de un webhook síncrono (B-1078):
   * la petición se corta con lo que ocurra primero, el timeout propio o esa señal.
   */
  private fetchWompi(url: string, init: RequestInit = {}, plazo?: AbortSignal): Promise<Response> {
    const propio = AbortSignal.timeout(TIMEOUT_WOMPI_MS)
    return fetch(url, { ...init, signal: plazo ? AbortSignal.any([propio, plazo]) : propio })
  }

  getPublicKey(): string {
    return this.config.publicKey
  }

  // Pública (no `private`) para poder testearla directamente: es una función
  // pura que verifica la integridad del cobro (Wompi la recalcula del lado
  // del servidor y rechaza la transacción si no coincide), así que merece
  // cobertura propia sin depender de mockear `fetch` en `createTransaction`.
  integritySignature(reference: string, amountInCents: number, currency: string): string {
    const data = `${reference}${amountInCents}${currency}${this.config.integrityKey}`
    return createHash('sha256').update(data).digest('hex')
  }

  async getAcceptanceToken(plazo?: AbortSignal): Promise<string> {
    const res = await this.fetchWompi(`${this.baseUrl}/merchants/${this.config.publicKey}`, {}, plazo)
    if (!res.ok) throw new WompiHttpError(`Wompi merchants ${res.status}`, res.status)
    const body = (await res.json()) as {
      data: { presigned_acceptance: { acceptance_token: string } }
    }
    return body.data.presigned_acceptance.acceptance_token
  }

  async createTransaction(params: CreateTransactionParams, plazo?: AbortSignal): Promise<WompiTransaction> {
    const res = await this.fetchWompi(
      `${this.baseUrl}/transactions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.privateKey}`,
        },
        body: JSON.stringify({
          amount_in_cents: params.amountInCents,
          currency: params.currency,
          customer_email: params.customerEmail,
          reference: params.reference,
          redirect_url: params.redirectUrl,
          acceptance_token: params.acceptanceToken,
          signature: this.integritySignature(params.reference, params.amountInCents, params.currency),
          payment_method: params.paymentMethod ?? { type: 'CARD' },
          ...(params.customerData ? { customer_data: params.customerData } : {}),
        }),
      },
      plazo,
    )
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new WompiHttpError(`Wompi ${res.status}: ${JSON.stringify(err)}`, res.status, err)
    }
    return ((await res.json()) as { data: WompiTransaction }).data
  }

  async getTransaction(id: string, plazo?: AbortSignal): Promise<WompiTransaction> {
    const res = await this.fetchWompi(
      `${this.baseUrl}/transactions/${encodeURIComponent(id)}`,
      { headers: { Authorization: `Bearer ${this.config.privateKey}` } },
      plazo,
    )
    // WompiHttpError (subclase de Error, mismo mensaje) lleva el status: el webhook entrante distingue 404 de 5xx (B-1900).
    if (!res.ok) throw new WompiHttpError(`Wompi ${res.status}`, res.status)
    return ((await res.json()) as { data: WompiTransaction }).data
  }

  /**
   * Busca transacciones por `reference` (B-1095): `GET /transactions?reference=<ref>`. Verificado en sandbox el
   * 2026-10-09 que Wompi FILTRA (existente -> 1, inexistente -> 0), pero un parámetro no documentado puede dejar de
   * respetarse: se vuelve a filtrar aquí por `reference` EXACTA y nunca se confía en el orden ni en `data[0]`
   * (con el filtro ignorado sería la transacción de otro comprador). Lanza si Wompi responde no-2xx.
   */
  async findTransactionsByReference(reference: string, plazo?: AbortSignal): Promise<WompiTransaction[]> {
    const qs = new URLSearchParams({ reference })
    const res = await this.fetchWompi(
      `${this.baseUrl}/transactions?${qs}`,
      { headers: { Authorization: `Bearer ${this.config.privateKey}` } },
      plazo,
    )
    if (!res.ok) throw new Error(`Wompi búsqueda por reference ${res.status}`)
    const body = (await res.json()) as { data?: unknown }
    const filas = Array.isArray(body.data) ? body.data : []
    return filas.filter(
      (t): t is WompiTransaction => typeof t === 'object' && t !== null && (t as WompiTransaction).reference === reference,
    )
  }

  /**
   * Variante ESTRICTA de `findTransactionsByReference` para cerrar huérfanas (B-2804), donde «vacío» autoriza un
   * `CHARGE_FAILURE` y por tanto tiene que ser una respuesta afirmativa de Wompi. Lanza, en vez de devolver `[]`, si
   * la respuesta 2xx no trae `data` como array, y si trae alguna fila que no sea de esa `reference` exacta (señal de
   * que Wompi ignoró el filtro: el vacío filtrado aquí no probaría nada). `findTransactionsByReference` no cambia.
   */
  async findTransactionsByReferenceEstricta(reference: string): Promise<WompiTransaction[]> {
    const qs = new URLSearchParams({ reference })
    const res = await this.fetchWompi(`${this.baseUrl}/transactions?${qs}`, {
      headers: { Authorization: `Bearer ${this.config.privateKey}` },
    })
    if (!res.ok) throw new Error(`Wompi búsqueda por reference ${res.status}`)
    const body = (await res.json()) as { data?: unknown }
    if (!Array.isArray(body.data)) throw new Error('Wompi búsqueda por reference: respuesta sin data array')
    const filas: unknown[] = body.data
    const exactas = filas.filter(
      (t): t is WompiTransaction => typeof t === 'object' && t !== null && (t as WompiTransaction).reference === reference,
    )
    if (exactas.length !== filas.length) {
      throw new Error(`Wompi búsqueda por reference: ${filas.length - exactas.length} filas de otra referencia (¿filtro ignorado?)`)
    }
    return exactas
  }

  /**
   * Lista transacciones creadas en `[desde, hasta]` para la conciliación (B-412).
   *
   * `GET /transactions?from_date&until_date&page&page_size` con la llave privada, fechas `YYYY-MM-DD`
   * (granularidad de día, por eso se filtra después por `created_at` si viene). Verificado contra el sandbox:
   * la respuesta es `{ data: [...], meta: { page, page_size, total_results } }`; Wompi NO envía `total_pages`.
   * Se pagina con `ceil(total_results / page_size)` y, por defensa ante un `meta` ausente, también se corta
   * al recibir una página vacía o con menos filas que `page_size`. `MAX_PAGINAS_LISTADO` evita un bucle infinito.
   */
  async listTransactions(desde: Date, hasta: Date): Promise<WompiTransaction[]> {
    const dia = (d: Date) => d.toISOString().slice(0, 10)
    const todas: WompiTransaction[] = []
    for (let pagina = 1; pagina <= MAX_PAGINAS_LISTADO; pagina++) {
      const qs = new URLSearchParams({
        from_date: dia(desde),
        until_date: dia(hasta),
        page: String(pagina),
        page_size: String(TAM_PAGINA_LISTADO),
      })
      const res = await this.fetchWompi(`${this.baseUrl}/transactions?${qs}`, {
        headers: { Authorization: `Bearer ${this.config.privateKey}` },
      })
      if (!res.ok) throw new Error(`Wompi listado ${res.status}`)
      const body = (await res.json()) as {
        data?: WompiTransaction[]
        meta?: { page?: number; page_size?: number; total_results?: number }
      }
      const filas = body.data ?? []
      todas.push(...filas)
      const { total_results: total, page_size: tamMeta } = body.meta ?? {}
      const tam = tamMeta || TAM_PAGINA_LISTADO
      if (filas.length === 0 || filas.length < tam) break
      if (total != null && pagina >= Math.ceil(total / tam)) break
      if (pagina === MAX_PAGINAS_LISTADO) {
        console.warn(
          `Wompi listado: se alcanzó el tope de ${MAX_PAGINAS_LISTADO} páginas (${todas.length} transacciones); puede haber más sin conciliar`,
        )
      }
    }
    return todas.filter((t) => {
      if (!t.created_at) return true
      const creada = new Date(t.created_at).getTime()
      return creada >= desde.getTime() && creada <= hasta.getTime()
    })
  }

  /**
   * Crea un reembolso (parcial o total) con `POST /refunds` (B-432).
   *
   * El endpoint `POST /transactions/{id}/refund` que se usaba antes NO existe
   * (404 con cuerpo vacío, verificado contra el sandbox el 2026-10-06). El real
   * recibe `{transaction_id, amount_in_cents, references}` y responde 201.
   * `/transactions/{id}/void` solo anula por el monto completo.
   *
   * «V2» de reembolsos (B-2856): desde el 2026-12-01 el sandbox responde 422
   * («V1 refund API is not supported in sandbox») si falta `references`; con la
   * clave, el mismo endpoint responde 201. Se envía SIEMPRE (sandbox y producción)
   * un único elemento determinista (`etiquetaReembolso`): el id de Saleor de la
   * transacción saneado, o el `transactionId` de Wompi. No es idempotencia.
   * En sandbox el reembolso llega ya `APPROVED` (o `DECLINED`); en producción la
   * documentación lo da en `PENDING` y pasa a `APPROVED` después (`getRefund`).
   */
  async refundTransaction(
    transactionId: string,
    amountInCents: number,
    plazo?: AbortSignal,
    etiqueta?: string,
  ): Promise<WompiRefund> {
    const res = await this.fetchWompi(
      `${this.baseUrl}/refunds`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.privateKey}`,
        },
        body: JSON.stringify({
          transaction_id: transactionId,
          amount_in_cents: amountInCents,
          references: [etiquetaReembolso(etiqueta, transactionId)],
        }),
      },
      plazo,
    )
    if (!res.ok) {
      const err = await res.text().catch(() => '')
      // B-2524: cuerpo parseado y estructurado para que el handler pueda mostrar el motivo de un 4xx.
      let cuerpo: unknown
      try {
        cuerpo = JSON.parse(err)
      } catch {
        cuerpo = undefined
      }
      throw new WompiHttpError(`Wompi refund ${res.status}: ${err}`, res.status, cuerpo)
    }
    return ((await res.json()) as { data: WompiRefund }).data
  }

  async getRefund(id: string | number, plazo?: AbortSignal): Promise<WompiRefund> {
    const res = await this.fetchWompi(
      `${this.baseUrl}/refunds/${id}`,
      { headers: { Authorization: `Bearer ${this.config.privateKey}` } },
      plazo,
    )
    if (!res.ok) throw new WompiHttpError(`Wompi getRefund ${res.status}`, res.status)
    return ((await res.json()) as { data: WompiRefund }).data
  }

  async voidTransaction(id: string, plazo?: AbortSignal): Promise<void> {
    const res = await this.fetchWompi(
      `${this.baseUrl}/transactions/${id}/void`,
      { method: 'POST', headers: { Authorization: `Bearer ${this.config.privateKey}` } },
      plazo,
    )
    if (!res.ok) throw new Error(`Wompi void ${res.status}`)
  }
}

export function wompiClient(): WompiClient {
  return new WompiClient({
    publicKey: process.env.WOMPI_PUBLIC_KEY ?? '',
    privateKey: process.env.WOMPI_PRIVATE_KEY ?? '',
    integrityKey: process.env.WOMPI_INTEGRITY_KEY ?? '',
    sandboxMode: process.env.WOMPI_SANDBOX !== 'false',
  })
}
