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

/** Tipos de evento que esta App reporta: cobro (partes 4 y 5) y cierres de la conciliación (parte 5, B-2822). */
export type TipoEventoReportado = 'CHARGE_SUCCESS' | 'CHARGE_FAILURE' | 'REFUND_SUCCESS' | 'REFUND_FAILURE'

export interface ParamsReporte {
  transactionId: string
  type: TipoEventoReportado
  amount: number
  pspReference: string
  message: string
  /** Omitido: Saleor conserva las acciones que ya tenía la transacción. */
  availableActions?: Array<'REFUND'>
}

// ─── Listados de la conciliación (B-430 parte 5, B-2822) ─────────────────────────────────────────────────────

/** Tamaño de página y tope de páginas (los de wompi, `TAM_PAGINA_SOLICITUDES`/`MAX_PAGINAS_SOLICITUDES`). */
export const TAM_PAGINA = 50
export const MAX_PAGINAS = 5

export type AutorSaleor = { __typename: string; id?: string } | null

export interface EventoConFecha extends EventoSaleor {
  createdAt: string
  createdBy: AutorSaleor
}

/** Transacción candidata de la conciliación, con lo que necesita para decidir sin otra consulta. */
export interface TransaccionConciliable {
  id: string
  /** Saleor lo declara `String!`: sin psp llega como cadena vacía. */
  pspReference: string
  createdAt: string
  createdBy: AutorSaleor
  chargedAmount: number
  refundPendingAmount: number
  /** Carrito y pedido de la transacción (B-3071); solo los pide el listado de cobros abiertos. */
  checkoutId?: string | null
  orderId?: string | null
  events: EventoConFecha[]
}

export interface ListadoConciliacion {
  /** Id de esta App en Saleor; ausente si Saleor no lo devolvió (entonces no se toca nada). */
  appId?: string
  transacciones: TransaccionConciliable[]
}

export interface ParamsListado {
  desde: Date
  /** Se invoca si quedaban más páginas al llegar al tope (hay transacciones sin revisar). */
  alLlegarAlTope?: () => void
}

/**
 * Las de wompi (`QUERY_TRANSACCIONES_CON_ACCION_REQUERIDA`, `TransaccionesConSolicitud`, validadas contra el fork) con
 * el tipo de evento escrito en el documento y los campos que usa la conciliación. El filtro `events` exige Saleor ≥
 * 3.23. NO filtra por autor: el permiso HANDLE_PAYMENTS deja ver transacciones de otras Apps (wompi), y lo descarta el
 * llamador comparando `createdBy` con `app.id`.
 */
// Dos literales y no una plantilla común: `scripts/contrato-mutaciones/validar.py` (repo raíz) solo resuelve
// interpolaciones de constantes del archivo; con el tipo interpolado el documento quedaría sin medir.
export const QUERY_TRANSACCIONES_ABIERTAS = `query TransaccionesAbiertasMercadoPago($desde: DateTime!, $after: String) {
    app { id }
    transactions(
      first: ${TAM_PAGINA}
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
          refundPendingAmount { amount }
          checkout { id }
          order { id }
          events { type pspReference createdAt amount { amount currency } createdBy { __typename ... on App { id } } }
        }
      }
    }
  }`

export const QUERY_TRANSACCIONES_CON_REEMBOLSO = `query TransaccionesConReembolsoMercadoPago($desde: DateTime!, $after: String) {
    app { id }
    transactions(
      first: ${TAM_PAGINA}
      after: $after
      where: { events: [{ type: { eq: REFUND_REQUEST }, createdAt: { gte: $desde } }] }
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
          refundPendingAmount { amount }
          events { type pspReference createdAt amount { amount currency } createdBy { __typename ... on App { id } } }
        }
      }
    }
  }`

/** Lo que el handler de notificaciones y la conciliación necesitan de Saleor; un doble de prueba la cumple sin red. */
export interface ClienteSaleor {
  obtenerEventosTransaccion(transactionId: string, plazo?: AbortSignal): Promise<EventoSaleor[] | null>
  reportarEvento(params: ParamsReporte, plazo?: AbortSignal): Promise<ResultadoReporte>
  /** Transacciones con algún `CHARGE_ACTION_REQUIRED` desde `desde`. Lanza si falla el transporte. */
  listarTransaccionesAbiertas(params: ParamsListado): Promise<ListadoConciliacion>
  /** Transacciones con algún `REFUND_REQUEST` desde `desde`. Lanza si falla el transporte. */
  listarTransaccionesConReembolso(params: ParamsListado): Promise<ListadoConciliacion>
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

const texto = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function aAutor(autor: unknown): AutorSaleor {
  if (typeof autor !== 'object' || autor === null) return null
  const id = texto(prop(autor, 'id'))
  return { __typename: texto(prop(autor, '__typename')) ?? '', ...(id ? { id } : {}) }
}

function aEvento(e: unknown): EventoConFecha {
  const monto = prop(e, 'amount')
  return {
    type: texto(prop(e, 'type')) ?? '',
    pspReference: texto(prop(e, 'pspReference')),
    createdAt: texto(prop(e, 'createdAt')) ?? '',
    createdBy: aAutor(prop(e, 'createdBy')),
    amount: Number(prop(monto, 'amount')),
    currency: texto(prop(monto, 'currency')),
  }
}

function aTransaccion(node: unknown): TransaccionConciliable {
  const eventos = prop(node, 'events')
  if (!Array.isArray(eventos)) throw new SaleorNoAtendio('Saleor devolvió una transacción sin eventos', false)
  return {
    id: texto(prop(node, 'id')) ?? '',
    pspReference: texto(prop(node, 'pspReference')) ?? '',
    createdAt: texto(prop(node, 'createdAt')) ?? '',
    createdBy: aAutor(prop(node, 'createdBy')),
    chargedAmount: Number(prop(prop(node, 'chargedAmount'), 'amount')),
    refundPendingAmount: Number(prop(prop(node, 'refundPendingAmount'), 'amount')),
    checkoutId: texto(prop(prop(node, 'checkout'), 'id')),
    orderId: texto(prop(prop(node, 'order'), 'id')),
    events: eventos.map(aEvento),
  }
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

  /** Pagina hasta `MAX_PAGINAS`; lanza si falla el transporte o la forma (un listado raro no es «nada que hacer»). */
  async function listar(documento: string, params: ParamsListado): Promise<ListadoConciliacion> {
    const transacciones: TransaccionConciliable[] = []
    let appId: string | undefined
    let after: string | null = null
    for (let pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
      const data = await peticion(documento, { desde: params.desde.toISOString(), after })
      appId = appId ?? texto(prop(prop(data, 'app'), 'id')) ?? undefined
      const conexion = prop(data, 'transactions')
      const aristas = prop(conexion, 'edges')
      if (!Array.isArray(aristas)) throw new SaleorNoAtendio('Saleor devolvió un listado de transacciones sin la forma esperada', false)
      for (const arista of aristas) transacciones.push(aTransaccion(prop(arista, 'node')))
      const info = prop(conexion, 'pageInfo')
      if (prop(info, 'hasNextPage') !== true) break
      if (pagina === MAX_PAGINAS) params.alLlegarAlTope?.()
      after = texto(prop(info, 'endCursor'))
    }
    return { ...(appId ? { appId } : {}), transacciones }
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
          ...(params.availableActions === undefined ? {} : { availableActions: params.availableActions }),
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

    listarTransaccionesAbiertas: (params) => listar(QUERY_TRANSACCIONES_ABIERTAS, params),
    listarTransaccionesConReembolso: (params) => listar(QUERY_TRANSACCIONES_CON_REEMBOLSO, params),
  }
}
