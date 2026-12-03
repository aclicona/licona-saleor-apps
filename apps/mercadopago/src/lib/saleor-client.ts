/**
 * Cliente GraphQL de Saleor de la App de Mercado Pago (B-430 parte 4, B-2821).
 *
 * Gemelo de `apps/wompi/src/lib/saleor-client.ts` en lo que importa (el mismo documento `transactionEventReport`,
 * `alreadyProcessed`, errores de negocio como datos y no como excepción, timeout propio de 10 s, token de la App en
 * `Authorization`), con dos diferencias deliberadas:
 *
 * - **Sin `graphql-request`**: `fetch` inyectable, como el cliente de Mercado Pago (ruling de Fable: sin dependencias
 *   ni lock nuevos para dos operaciones). Es el segundo y último módulo de `src/` con red (`sin-red.test.ts`); la
 *   red de aquí va a Saleor, nunca a Mercado Pago.
 * - **Lanza `SaleorNoAtendio`** con la clasificación ya hecha (`autenticacion`): el handler no reimplementa el
 *   duck-typing de `saleor-errors.ts` de wompi. Cualquier fallo de transporte significa «el evento NO llegó a
 *   Saleor» → el handler responde 5xx y Mercado Pago reintenta.
 *
 * El token sale de `SALEOR_APP_TOKEN` (lo entrega `/api/register` y lo pone el aprovisionamiento, como en wompi);
 * sin él el handler responde 503 antes de llegar aquí (arranque degradado, `lib/registro.ts`).
 */

/** Mismo documento que wompi: lo valida `scripts/contrato-mutaciones` contra el schema del fork. */
export const MUTACION_TRANSACTION_EVENT_REPORT = `mutation TransactionEventReport(
    $transactionId: ID!
    $type: TransactionEventTypeEnum!
    $amount: PositiveDecimal!
    $pspReference: String!
    $message: String
    $availableActions: [TransactionActionEnum!]
  ) {
    transactionEventReport(
      id: $transactionId
      type: $type
      amount: $amount
      pspReference: $pspReference
      message: $message
      availableActions: $availableActions
    ) {
      alreadyProcessed
      transaction { id }
      errors { field message code }
    }
  }`

/** Eventos de la transacción: de aquí sale el importe que Saleor pidió cobrar (`CHARGE_REQUEST`). */
export const QUERY_EVENTOS_TRANSACCION = `query EventosTransaccionMercadoPago($id: ID!) {
    transaction(id: $id) {
      id
      events { type pspReference amount { amount currency } }
    }
  }`

/** Timeout de cada llamada a Saleor (como `TIMEOUT_SALEOR_MS` de wompi). */
export const TIMEOUT_SALEOR_MS = 10_000

/** Códigos de error de negocio de `transactionEventReport` que el handler trata aparte (los de wompi). */
export const CODIGO_IMPORTE_INCONSISTENTE = 'INCORRECT_DETAILS'
export const CODIGO_TRANSACCION_INEXISTENTE = 'NOT_FOUND'

/**
 * Excepciones que el fork serializa cuando el token de la App no sirve (Saleor responde HTTP 200 con un error
 * GraphQL). Copia de `CODIGOS_AUTENTICACION` de `apps/wompi/src/lib/saleor-errors.ts` (B-1336).
 */
const CODIGOS_AUTENTICACION = new Set([
  'PermissionDenied',
  'ExpiredSignatureError',
  'InvalidSignatureError',
  'DecodeError',
  'InvalidTokenError',
  'ImmatureSignatureError',
])

/**
 * Saleor no atendió la petición: red, timeout, HTTP no-2xx o error GraphQL de nivel superior.
 * `autenticacion`: el token de la App no sirve (401/403 o un código de `CODIGOS_AUTENTICACION`); un humano tiene
 * que rotarlo. El mensaje nunca lleva el token ni la respuesta cruda.
 */
export class SaleorNoAtendio extends Error {
  constructor(
    message: string,
    readonly autenticacion: boolean,
  ) {
    super(message)
    this.name = 'SaleorNoAtendio'
  }
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface SaleorConfig {
  apiUrl: string
  token: string
  fetchFn?: FetchFn
}

export interface EventoSaleor {
  type: string
  pspReference: string | null
  amount: number
  currency: string | null
}

export interface ErrorEventoSaleor {
  field: string | null
  message: string | null
  code: string
}

/** Resultado de `transactionEventReport` (mismo contrato que `TransactionEventReportResult` de wompi). */
export interface ResultadoReporte {
  alreadyProcessed: boolean
  errors: ErrorEventoSaleor[]
}

export interface ParamsReporte {
  transactionId: string
  type: 'CHARGE_SUCCESS'
  amount: number
  pspReference: string
  message: string
  availableActions: Array<'REFUND'>
}

/** Lo que el handler de notificaciones necesita de Saleor; un doble de prueba la cumple sin red. */
export interface ClienteSaleor {
  obtenerEventosTransaccion(transactionId: string, plazo?: AbortSignal): Promise<EventoSaleor[] | null>
  reportarEvento(params: ParamsReporte, plazo?: AbortSignal): Promise<ResultadoReporte>
}

interface RespuestaGraphQL {
  data?: unknown
  errors?: Array<{ extensions?: { exception?: { code?: unknown } } }>
}

function prop(o: unknown, clave: string): unknown {
  return typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[clave] : undefined
}

function esAutenticacion(errores: RespuestaGraphQL['errors']): boolean {
  return (errores ?? []).some((e) => {
    const codigo = e?.extensions?.exception?.code
    return typeof codigo === 'string' && CODIGOS_AUTENTICACION.has(codigo)
  })
}

export function crearClienteSaleor({ apiUrl, token, fetchFn = fetch }: SaleorConfig): ClienteSaleor {
  async function peticion(documento: string, variables: Record<string, unknown>, plazo?: AbortSignal): Promise<unknown> {
    const propio = AbortSignal.timeout(TIMEOUT_SALEOR_MS)
    const signal = plazo ? AbortSignal.any([propio, plazo]) : propio
    let res: Response
    try {
      res = await fetchFn(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: documento, variables }),
        redirect: 'error',
        signal,
      })
    } catch {
      throw new SaleorNoAtendio(`Saleor sin respuesta${signal.aborted ? ' (plazo agotado)' : ''}`, false)
    }
    if (res.status === 401 || res.status === 403) throw new SaleorNoAtendio(`Saleor ${res.status}`, true)
    if (!res.ok) throw new SaleorNoAtendio(`Saleor ${res.status}`, false)
    const json = (await res.json().catch(() => undefined)) as RespuestaGraphQL | undefined
    if (json === undefined || typeof json !== 'object' || json === null) {
      throw new SaleorNoAtendio('Saleor respondió sin JSON', false)
    }
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      throw new SaleorNoAtendio('Saleor respondió con errores GraphQL', esAutenticacion(json.errors))
    }
    return json.data
  }

  return {
    async obtenerEventosTransaccion(transactionId, plazo) {
      const data = await peticion(QUERY_EVENTOS_TRANSACCION, { id: transactionId }, plazo)
      const transaccion = prop(data, 'transaction')
      if (transaccion === null || transaccion === undefined) return null
      const eventos = prop(transaccion, 'events')
      if (!Array.isArray(eventos)) throw new SaleorNoAtendio('Saleor devolvió una transacción sin eventos', false)
      return eventos.map((e) => {
        const monto = prop(e, 'amount')
        const tipo = prop(e, 'type')
        const psp = prop(e, 'pspReference')
        const moneda = prop(monto, 'currency')
        return {
          type: typeof tipo === 'string' ? tipo : '',
          pspReference: typeof psp === 'string' ? psp : null,
          amount: Number(prop(monto, 'amount')),
          currency: typeof moneda === 'string' ? moneda : null,
        }
      })
    },

    async reportarEvento(params, plazo) {
      const data = await peticion(
        MUTACION_TRANSACTION_EVENT_REPORT,
        {
          transactionId: params.transactionId,
          type: params.type,
          amount: params.amount.toString(),
          pspReference: params.pspReference,
          message: params.message,
          availableActions: params.availableActions,
        },
        plazo,
      )
      const payload = prop(data, 'transactionEventReport')
      const errores = prop(payload, 'errors')
      return {
        alreadyProcessed: prop(payload, 'alreadyProcessed') === true,
        errors: Array.isArray(errores) ? (errores as ErrorEventoSaleor[]) : [],
      }
    },
  }
}
