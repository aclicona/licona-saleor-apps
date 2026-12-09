import { GraphQLClient, gql } from 'graphql-request'
import { accionesParaEvento, type AccionTransaccion } from './acciones.js'
import type { EntradaDetalleMedioPago } from './detalle-medio-pago.js'

const TRANSACTION_EVENT_REPORT = gql`
  mutation TransactionEventReport(
    $transactionId: ID!
    $type: TransactionEventTypeEnum!
    $amount: PositiveDecimal!
    $pspReference: String!
    $message: String
    $availableActions: [TransactionActionEnum!]
    $paymentMethodDetails: PaymentMethodDetailsInput
  ) {
    transactionEventReport(
      id: $transactionId
      type: $type
      amount: $amount
      pspReference: $pspReference
      message: $message
      availableActions: $availableActions
      paymentMethodDetails: $paymentMethodDetails
    ) {
      alreadyProcessed
      transaction { id }
      errors { field message code }
    }
  }
`

export type SaleorTransactionEventType =
  | 'CHARGE_SUCCESS'
  | 'CHARGE_FAILURE'
  | 'REFUND_SUCCESS'
  | 'REFUND_FAILURE'
  | 'CANCEL_SUCCESS'
  | 'CANCEL_FAILURE'
  | 'INFO'

/** Error de negocio devuelto por la propia mutación (no por el transporte). */
export interface SaleorTransactionEventError {
  field: string | null
  message: string | null
  code: string
}

/**
 * Resultado de `transactionEventReport`.
 *
 * `alreadyProcessed` es la pieza clave de toda la semántica de entrega: Saleor
 * deduplica del lado servidor por `pspReference` + `type` + importe dentro de
 * un `traced_atomic_transaction()` con `select_for_update`. Como la App manda
 * `pspReference` = id de la transacción de Wompi (estable entre reintentos),
 * un reintento idéntico devuelve `alreadyProcessed: true` sin crear nada.
 * Descartar este dato — como hacía la versión anterior, que devolvía `void` —
 * era tirar la única evidencia observable de que la idempotencia funciona.
 */
export interface TransactionEventReportResult {
  alreadyProcessed: boolean
  transactionId: string | null
  errors: SaleorTransactionEventError[]
}

interface TransactionEventReportResponse {
  transactionEventReport: {
    alreadyProcessed: boolean | null
    transaction: { id: string } | null
    errors: SaleorTransactionEventError[] | null
  } | null
}

/**
 * Timeout de la llamada a Saleor.
 *
 * Acotarlo es parte de la semántica de entrega, no una micro-optimización: sin
 * timeout, una instancia de Saleor colgada deja el handler esperando hasta que
 * Wompi corte por su lado, y entonces Wompi decide el reintento sin que la App
 * haya podido clasificar nada. Con timeout, la App corta primero, clasifica el
 * fallo como transitorio y responde 500 — que es la señal explícita para que
 * Wompi reintente.
 */
const TIMEOUT_SALEOR_MS = 10_000

/** Cliente GraphQL de Saleor con el token de la App. Lanza si falta la configuración. */
function crearClienteSaleor(opciones: { errorPolicy?: 'all' } = {}): GraphQLClient {
  const apiUrl = process.env.SALEOR_API_URL
  const token = process.env.SALEOR_APP_TOKEN
  if (!apiUrl || !token) throw new Error('SALEOR_API_URL o SALEOR_APP_TOKEN no están configuradas')

  return new GraphQLClient(apiUrl, {
    ...opciones,
    headers: { Authorization: `Bearer ${token}` },
  })
}

/** `undefined` hace que la variable no viaje (JSON la omite) y Saleor conserve las acciones actuales. */
function accionesDeclaradas(params: {
  type: SaleorTransactionEventType
  availableActions?: AccionTransaccion[] | null
}): AccionTransaccion[] | undefined {
  if (params.type === 'INFO') return undefined
  if (params.availableActions === undefined) return accionesParaEvento(params.type)
  return params.availableActions ?? undefined
}

/**
 * Reporta un evento de transacción a Saleor.
 *
 * Lanza si el transporte falla (red, timeout, HTTP no-2xx, error GraphQL de
 * nivel superior). NO lanza por errores de negocio de la mutación: esos vienen
 * en `errors` y el llamador tiene que decidir qué hacer con ellos, porque la
 * diferencia entre "Saleor no me atendió" y "Saleor me dijo que no" es
 * justamente la diferencia entre responder 500 y responder 200.
 */
export async function reportTransactionEvent(params: {
  transactionId: string
  type: SaleorTransactionEventType
  amount: number
  pspReference: string
  message?: string
  /** Omitido → `accionesParaEvento(type)`. Para `INFO` se ignora: la variable no viaja (Saleor sobrescribe las acciones si no es null). */
  availableActions?: AccionTransaccion[] | null
  /**
   * B-2862: medio de pago (`entradaDetalleMedioPago`). Omitido → la variable no viaja y Saleor conserva el medio
   * guardado. Saleor lo aplica también con `alreadyProcessed` (`transaction_event_report.py`), así que re-reportar
   * un evento existente rellena el medio de transacciones anteriores.
   */
  paymentMethodDetails?: EntradaDetalleMedioPago
}): Promise<TransactionEventReportResult> {
  const client = crearClienteSaleor()

  const data = await client.request<TransactionEventReportResponse>({
    document: TRANSACTION_EVENT_REPORT,
    variables: {
      transactionId: params.transactionId,
      type: params.type,
      amount: params.amount.toString(),
      pspReference: params.pspReference,
      message: params.message,
      availableActions: accionesDeclaradas(params),
      paymentMethodDetails: params.paymentMethodDetails,
    },
    signal: AbortSignal.timeout(TIMEOUT_SALEOR_MS),
  })

  const payload = data?.transactionEventReport

  return {
    alreadyProcessed: payload?.alreadyProcessed === true,
    transactionId: payload?.transaction?.id ?? null,
    errors: payload?.errors ?? [],
  }
}

// ─── Solicitudes pendientes (B-1083) ─────────────────────────────────────────

export type TipoSolicitud = 'CANCEL_REQUEST' | 'REFUND_REQUEST'

export interface EventoTransaccionSaleor {
  type: string
  pspReference: string | null
  createdAt: string
  amount: number
}

export interface TransaccionConSolicitudes {
  id: string
  cancelPendingAmount: number
  refundPendingAmount: number
  events: EventoTransaccionSaleor[]
}

/** Tamaño de página y tope de páginas: acotan el trabajo de una corrida de conciliación. */
const TAM_PAGINA_SOLICITUDES = 50
export const MAX_PAGINAS_SOLICITUDES = 5

const TRANSACCIONES_CON_SOLICITUD = gql`
  query TransaccionesConSolicitud($tipo: TransactionEventTypeEnum!, $desde: DateTime!, $after: String) {
    transactions(
      first: ${TAM_PAGINA_SOLICITUDES}
      after: $after
      where: { events: [{ type: { eq: $tipo }, createdAt: { gte: $desde } }] }
      sortBy: { field: CREATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          cancelPendingAmount { amount }
          refundPendingAmount { amount }
          events { type pspReference createdAt amount { amount } }
        }
      }
    }
  }
`

interface TransaccionesConSolicitudResponse {
  transactions: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
    edges: Array<{
      node: {
        id: string
        cancelPendingAmount: { amount: number }
        refundPendingAmount: { amount: number }
        events: Array<{ type: string; pspReference: string | null; createdAt: string; amount: { amount: number } }>
      }
    }>
  } | null
}

/**
 * Transacciones de esta App que tienen un evento `tipo` (CANCEL_REQUEST / REFUND_REQUEST) creado desde
 * `desde`. El filtro `events` exige Saleor ≥ 3.23. NO filtra por pendiente > 0: eso lo hace el llamador.
 * Pagina hasta `MAX_PAGINAS_SOLICITUDES`; lanza si falla el transporte.
 */
export async function listarTransaccionesConSolicitud(params: {
  tipo: TipoSolicitud
  desde: Date
  /** Se invoca si quedaban más páginas al llegar al tope (hay solicitudes sin revisar). */
  alLlegarAlTope?: () => void
}): Promise<TransaccionConSolicitudes[]> {
  const client = crearClienteSaleor()
  const resultado: TransaccionConSolicitudes[] = []
  let after: string | null = null

  for (let pagina = 1; pagina <= MAX_PAGINAS_SOLICITUDES; pagina++) {
    const data: TransaccionesConSolicitudResponse = await client.request<TransaccionesConSolicitudResponse>({
      document: TRANSACCIONES_CON_SOLICITUD,
      variables: { tipo: params.tipo, desde: params.desde.toISOString(), after },
      signal: AbortSignal.timeout(TIMEOUT_SALEOR_MS),
    })
    const conexion = data?.transactions
    for (const { node } of conexion?.edges ?? []) {
      resultado.push({
        id: node.id,
        cancelPendingAmount: Number(node.cancelPendingAmount.amount),
        refundPendingAmount: Number(node.refundPendingAmount.amount),
        events: node.events.map((e) => ({
          type: e.type,
          pspReference: e.pspReference,
          createdAt: e.createdAt,
          amount: Number(e.amount.amount),
        })),
      })
    }
    if (!conexion?.pageInfo.hasNextPage) break
    if (pagina === MAX_PAGINAS_SOLICITUDES) params.alLlegarAlTope?.()
    after = conexion.pageInfo.endCursor
  }
  return resultado
}

// ─── Transacciones con CHARGE_ACTION_REQUIRED (B-2804) ───────────────────────

export const QUERY_TRANSACCIONES_CON_ACCION_REQUERIDA = gql`
  query TransaccionesConAccionRequerida($desde: DateTime!, $after: String) {
    app { id }
    transactions(
      first: ${TAM_PAGINA_SOLICITUDES}
      after: $after
      where: { events: [{ type: { eq: CHARGE_ACTION_REQUIRED }, createdAt: { gte: $desde } }] }
      sortBy: { field: CREATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          pspReference
          createdAt
          createdBy { __typename ... on App { id } }
          chargedAmount { amount }
          authorizedAmount { amount }
          chargePendingAmount { amount }
          events {
            type
            pspReference
            createdAt
            amount { amount }
            createdBy { __typename ... on App { id } }
          }
        }
      }
    }
  }
`

export interface EventoConAutor extends EventoTransaccionSaleor {
  createdBy: AutorSaleor
}

export interface TransaccionConAccionRequerida {
  id: string
  /** Saleor lo declara `String!`: sin psp llega como cadena vacía. */
  pspReference: string
  createdAt: string
  createdBy: AutorSaleor
  chargedAmount: number
  authorizedAmount: number
  chargePendingAmount: number
  events: EventoConAutor[]
}

export interface TransaccionesConAccionRequerida {
  /** Id de esta App en Saleor; ausente si Saleor no lo devolvió (entonces no se cierra nada). */
  appId?: string
  transacciones: TransaccionConAccionRequerida[]
}

interface TransaccionesConAccionRequeridaResponse {
  app: { id: string } | null
  transactions: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
    edges: Array<{
      node: Omit<TransaccionConAccionRequerida, 'events' | 'chargedAmount' | 'authorizedAmount' | 'chargePendingAmount'> & {
        chargedAmount: { amount: number | string }
        authorizedAmount: { amount: number | string }
        chargePendingAmount: { amount: number | string }
        events: Array<Omit<EventoConAutor, 'amount'> & { amount: { amount: number | string } }>
      }
    }>
  } | null
}

/**
 * Transacciones con algún `CHARGE_ACTION_REQUIRED` creado desde `desde`, más el id de esta App, para cerrar las
 * huérfanas sin cobro en Wompi (`conciliacion-huerfanas.ts`). NO filtra por autor ni por psp: eso lo decide el
 * llamador. Misma paginación y tope que `listarTransaccionesConSolicitud`; lanza si falla el transporte.
 */
export async function listarTransaccionesConAccionRequerida(params: {
  desde: Date
  /** Se invoca si quedaban más páginas al llegar al tope (hay transacciones sin revisar). */
  alLlegarAlTope?: () => void
}): Promise<TransaccionesConAccionRequerida> {
  const client = crearClienteSaleor()
  const transacciones: TransaccionConAccionRequerida[] = []
  let appId: string | undefined
  let after: string | null = null

  for (let pagina = 1; pagina <= MAX_PAGINAS_SOLICITUDES; pagina++) {
    const data: TransaccionesConAccionRequeridaResponse = await client.request<TransaccionesConAccionRequeridaResponse>({
      document: QUERY_TRANSACCIONES_CON_ACCION_REQUERIDA,
      variables: { desde: params.desde.toISOString(), after },
      signal: AbortSignal.timeout(TIMEOUT_SALEOR_MS),
    })
    appId = appId ?? data?.app?.id
    const conexion = data?.transactions
    for (const { node } of conexion?.edges ?? []) {
      transacciones.push({
        id: node.id,
        pspReference: node.pspReference,
        createdAt: node.createdAt,
        createdBy: node.createdBy,
        chargedAmount: Number(node.chargedAmount.amount),
        authorizedAmount: Number(node.authorizedAmount.amount),
        chargePendingAmount: Number(node.chargePendingAmount.amount),
        events: node.events.map((e) => ({
          type: e.type,
          pspReference: e.pspReference,
          createdAt: e.createdAt,
          amount: Number(e.amount.amount),
          createdBy: e.createdBy,
        })),
      })
    }
    if (!conexion?.pageInfo.hasNextPage) break
    if (pagina === MAX_PAGINAS_SOLICITUDES) params.alLlegarAlTope?.()
    after = conexion.pageInfo.endCursor
  }
  return { appId, transacciones }
}

// ─── Eventos de una transacción (B-2525) ─────────────────────────────────────

const EVENTOS_DE_TRANSACCION = gql`
  query EventosDeTransaccion($id: ID!) {
    transaction(id: $id) {
      id
      events { type pspReference createdAt amount { amount } }
    }
  }
`

interface EventosDeTransaccionResponse {
  transaction: {
    id: string
    events: Array<{ type: string; pspReference: string | null; createdAt: string; amount: { amount: number } }>
  } | null
}

/** Eventos de una transacción de Saleor; `null` si no existe. Lanza si falla el transporte. */
export async function obtenerEventosTransaccion(transactionId: string): Promise<EventoTransaccionSaleor[] | null> {
  const client = crearClienteSaleor()
  const data = await client.request<EventosDeTransaccionResponse>({
    document: EVENTOS_DE_TRANSACCION,
    variables: { id: transactionId },
    signal: AbortSignal.timeout(TIMEOUT_SALEOR_MS),
  })
  if (!data?.transaction) return null
  return data.transaction.events.map((e) => ({
    type: e.type,
    pspReference: e.pspReference,
    createdAt: e.createdAt,
    amount: Number(e.amount.amount),
  }))
}

// ─── Transacciones de un checkout (B-2616) ───────────────────────────────────

/** Tope propio de la consulta: corre dentro del plazo global del webhook de inicio y debe dejarle margen. */
const TIMEOUT_TRANSACCIONES_CHECKOUT_MS = 4_000

export const QUERY_TRANSACCIONES_DE_CHECKOUT = gql`
  query TransaccionesDeCheckout($id: ID!) {
    app { id }
    checkout(id: $id) {
      transactions {
        id
        pspReference
        createdAt
        createdBy { __typename ... on App { id } }
        events {
          type
          pspReference
          createdAt
          createdBy { __typename ... on App { id } }
        }
      }
    }
  }
`

/** Autor según Saleor: una App (con `id`), un usuario (solo `__typename`) o `null` (p. ej. un fallo que crea Saleor). */
export type AutorSaleor = { __typename: string; id?: string } | null

export interface TransaccionDeCheckout {
  id: string
  pspReference: string
  createdAt: string
  createdBy: AutorSaleor
  events: Array<{ type: string | null; pspReference: string; createdAt: string; createdBy: AutorSaleor }>
}

export interface TransaccionesDeCheckout {
  /** Id de esta App en Saleor; ausente si Saleor no lo devolvió. */
  appId?: string
  transacciones: TransaccionDeCheckout[]
  /** Mensajes de errores GraphQL que llegaron junto a datos utilizables. */
  erroresParciales: string[]
}

interface TransaccionesDeCheckoutResponse {
  app: { id: string } | null
  checkout: { transactions: TransaccionDeCheckout[] | null } | null
}

/**
 * Transacciones de un checkout (requiere HANDLE_PAYMENTS, que el manifiesto ya pide).
 * `errorPolicy: 'all'`: un error en un campo anulable (`app`, `createdBy`) no tira la consulta, porque eso
 * dejaría la guardia abierta; se trata como «autor desconocido». Lanza si falla el transporte o si no llega
 * la lista de transacciones: «no sé» no es «no hay ninguna».
 */
export async function obtenerTransaccionesDelCheckout(
  checkoutId: string,
  signal: AbortSignal,
): Promise<TransaccionesDeCheckout> {
  const client = crearClienteSaleor({ errorPolicy: 'all' })
  const { data, errors } = await client.rawRequest<TransaccionesDeCheckoutResponse>({
    query: QUERY_TRANSACCIONES_DE_CHECKOUT,
    variables: { id: checkoutId },
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_TRANSACCIONES_CHECKOUT_MS)]),
  })
  const erroresParciales = (errors ?? []).map((e) => e.message)
  const transacciones = data?.checkout?.transactions
  if (!transacciones) {
    throw new Error(`Saleor no devolvió las transacciones del checkout: ${erroresParciales.join('; ')}`)
  }
  return { appId: data.app?.id, transacciones, erroresParciales }
}
