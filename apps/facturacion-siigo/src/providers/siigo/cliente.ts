import type { ConfigSiigo } from '../../config.js'
import type { CuerpoFacturaSiigo } from './mapear-factura.js'

/**
 * Cliente HTTP de la API de Siigo (B-440, parte 2 — B-2814).
 *
 * El handler todavía NO lo usa (eso es la parte 3): la App sigue apagada.
 *
 * Autenticación: `POST {apiUrl}/auth` con `{ username, access_key }` devuelve un
 * `access_token` que dura ~24 h (`expires_in`, en segundos, si viene). Se guarda
 * en memoria y se reutiliza hasta poco antes de vencer; si una llamada de API
 * responde 401 se renueva UNA vez y se repite. `Partner-Id` viaja en TODAS las
 * llamadas, la de auth incluida.
 *
 * Clasificación de fallos — la pregunta es «¿pudo quedar creada la factura?»,
 * porque una factura electrónica emitida ante la DIAN no se des-emite:
 *
 *  - `no_creada`: con certeza no se emitió nada y reintentar es seguro.
 *    401 persistente (tras renovar), 429, fallo de conexión ANTES de enviar
 *    (DNS, conexión rechazada, timeout de conexión, TLS) y CUALQUIER fallo del
 *    `POST /auth` (sin token no se envía la factura).
 *  - `validacion`: Siigo leyó la factura y la rechazó (400, 422, 403, 404, 409…).
 *    No se emitió, pero reintentar lo mismo vuelve a fallar: no reintentable.
 *    Conserva los `Errors[].Code` del cuerpo (NO los `Message`: pueden citar el
 *    documento del cliente).
 *  - `ambiguo`: la petición salió y no sabemos qué pasó — timeout/abort, conexión
 *    cortada a mitad, 5xx, 408, o un 2xx sin `id` legible. Revisión humana,
 *    NUNCA reintento automático (sería una factura duplicada).
 *
 * Ante un error desconocido el default es `ambiguo`: el error seguro es no emitir.
 *
 * Este módulo no loguea: lanza `ErrorSiigo` sin token, `access_key` ni datos del
 * cliente, y el llamador decide qué escribir (ver el candado `lib/candado-logs.test.ts`).
 *
 * ⚠️ Forma de las respuestas de Siigo (`access_token`, `expires_in`, `id`, `name`,
 * `number`, `Errors[].Code`) tomada de su documentación pública/ejemplos, NO
 * verificada contra su API real: se valida en la parte 3 con la cuenta de pruebas.
 */

export type ClaseErrorSiigo = 'no_creada' | 'validacion' | 'ambiguo'
/**
 * `consulta` = lecturas (GET) del reconciliador y del script de catálogos (B-2816).
 * En una consulta la clase no habla de facturas: todo fallo de lectura es `ambiguo`
 * («no sé qué hay»), y quien lee nunca toma un fallo por «no existe».
 */
export type OperacionSiigo = 'auth' | 'crear_factura' | 'consulta'

/** Error tipado del cliente de Siigo. Nunca lleva credenciales ni datos personales. */
export class ErrorSiigo extends Error {
  constructor(
    public readonly clase: ClaseErrorSiigo,
    public readonly operacion: OperacionSiigo,
    public readonly motivo: string,
    public readonly status?: number,
    /** `Errors[].Code` de Siigo, si venían en el cuerpo. */
    public readonly codigos: readonly string[] = [],
  ) {
    super(`siigo ${operacion} ${clase}: ${motivo}${status ? ` (HTTP ${status})` : ''}${codigos.length ? ` [${codigos.join(', ')}]` : ''}`)
    this.name = 'ErrorSiigo'
  }

  /** Solo `no_creada` admite reintento automático. */
  get reintentable(): boolean {
    return this.clase === 'no_creada'
  }
}

/** Factura creada en Siigo. */
export interface FacturaCreada {
  /** Id (uuid) del comprobante en Siigo. */
  id: string
  /** Nombre del comprobante, p. ej. `FV-1-123`. */
  nombre?: string
  /** Consecutivo de la factura. */
  numero?: number
}

export type CredencialesSiigo = Pick<ConfigSiigo, 'apiUrl' | 'username' | 'accessKey' | 'partnerId'>

export interface OpcionesClienteSiigo {
  /** Por defecto `globalThis.fetch`. Los tests inyectan un doble. */
  fetch?: typeof fetch
  /** Tope de cada petición (auth y API). */
  timeoutMs?: number
  /** Reloj inyectable (ms epoch) para la caducidad del token. */
  ahora?: () => number
}

export interface ClienteSiigo {
  crearFactura(cuerpo: CuerpoFacturaSiigo): Promise<FacturaCreada>
}

/** Factura tal como la lista `GET /v1/invoices` (solo lo que usa el reconciliador). */
export interface FacturaListada {
  id: string
  nombre?: string
  fecha?: string
  observaciones?: string
}

export type ParametrosConsulta = Record<string, string | number>

/** Lecturas de la API de Siigo (B-2816): reconciliador y script de catálogos. */
export interface ClienteSiigoLectura {
  /** `GET {ruta}?{params}` autenticado; devuelve el JSON tal cual. */
  consultar(ruta: string, params?: ParametrosConsulta): Promise<unknown>
  /**
   * TODAS las facturas creadas desde `creadoDesde` (`yyyy-MM-dd`, filtro `created_start`).
   * Lanza si no puede recorrer el listado completo: un listado parcial no prueba
   * que una factura no exista.
   */
  listarFacturas(filtro: { creadoDesde: string }): Promise<FacturaListada[]>
}

export const TAMANO_PAGINA_SIIGO = 100
/** Tope de páginas de un listado (10 000 facturas); más allá se lanza en vez de truncar. */
export const MAX_PAGINAS_SIIGO = 100

export const TIMEOUT_SIIGO_MS = 30_000
/** Vigencia del token si Siigo no manda `expires_in`. */
export const VIGENCIA_TOKEN_POR_DEFECTO_S = 24 * 60 * 60
/** Se renueva el token este margen antes de que venza. */
export const MARGEN_RENOVACION_MS = 5 * 60 * 1000

/**
 * Códigos de error de red (undici/Node) que ocurren ANTES de que la petición
 * salga: no hubo conexión establecida, así que Siigo no recibió nada.
 * `ECONNRESET`/`UND_ERR_SOCKET` NO están: el corte pudo ser a mitad de envío.
 */
const CODIGOS_ANTES_DE_ENVIAR = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** Código de red de un error de `fetch` (`err.code` o `err.cause.code`). */
function codigoDeRed(err: unknown): string | undefined {
  for (const e of [err, (err as { cause?: unknown })?.cause]) {
    const codigo = (e as { code?: unknown })?.code
    if (typeof codigo === 'string') return codigo
  }
  return undefined
}

function esAbort(err: unknown): boolean {
  const nombre = (err as { name?: unknown })?.name
  return nombre === 'AbortError' || nombre === 'TimeoutError'
}

/** `Errors[].Code` del cuerpo de error de Siigo; nunca lanza. */
function codigosDeSiigo(cuerpo: unknown): string[] {
  const errores = (cuerpo as { Errors?: unknown })?.Errors
  if (!Array.isArray(errores)) return []
  return errores
    .map((e) => (e as { Code?: unknown })?.Code)
    .filter((c): c is string => typeof c === 'string' && c.length > 0)
}

async function leerJson(respuesta: Response): Promise<unknown> {
  try {
    return await respuesta.json()
  } catch {
    // Cuerpo vacío o no-JSON: quien llama decide qué significa (p. ej. 2xx sin id → ambiguo).
    return undefined
  }
}

/** Respuesta con el cuerpo ya leído (o `undefined` si no era JSON o venció el tope). */
interface Recibido {
  respuesta: Response
  datos: unknown
  cuerpoVencido: boolean
}

/** Pagina `{ pagination, results }` de Siigo; `null` si la forma no es esa. */
export interface PaginaSiigo {
  results: unknown[]
  /** `pagination.total_results`; `null` si no viene (no se puede saber si hay más). */
  totalResults: number | null
  /** `pagination.page` anunciada; `null` si no viene. */
  pagina: number | null
}

export function leerPagina(datos: unknown): PaginaSiigo | null {
  const d = datos as { results?: unknown; pagination?: { total_results?: unknown; page?: unknown } } | null
  if (!d || !Array.isArray(d.results)) return null
  const { total_results: total, page } = d.pagination ?? {}
  return {
    results: d.results,
    totalResults: typeof total === 'number' ? total : null,
    pagina: typeof page === 'number' ? page : null,
  }
}

function facturaListada(r: unknown): FacturaListada | null {
  const f = r as { id?: unknown; name?: unknown; date?: unknown; observations?: unknown } | null
  if (typeof f?.id !== 'string' || f.id === '') return null
  const texto = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
  const [nombre, fecha, observaciones] = [texto(f.name), texto(f.date), texto(f.observations)]
  return {
    id: f.id,
    ...(nombre ? { nombre } : {}),
    ...(fecha ? { fecha } : {}),
    ...(observaciones ? { observaciones } : {}),
  }
}

export function crearClienteSiigo(
  credenciales: CredencialesSiigo,
  opciones: OpcionesClienteSiigo = {},
): ClienteSiigo & ClienteSiigoLectura {
  const hacerFetch = opciones.fetch ?? globalThis.fetch
  const timeoutMs = opciones.timeoutMs ?? TIMEOUT_SIIGO_MS
  const ahora = opciones.ahora ?? Date.now
  const base = credenciales.apiUrl.replace(/\/+$/, '')

  let token: { valor: string; venceEn: number } | null = null
  let autenticando: Promise<string> | null = null

  /**
   * `fetch` con tope que cubre TAMBIÉN la lectura del cuerpo: un servidor que manda
   * las cabeceras y nunca termina el cuerpo no puede colgar la emisión. Propaga el
   * error crudo de `fetch` para que cada operación lo clasifique; `cuerpoVencido`
   * dice si el tope venció leyendo el cuerpo (las cabeceras sí llegaron).
   */
  async function pedir(ruta: string, init: RequestInit): Promise<Recibido> {
    const controlador = new AbortController()
    const temporizador = setTimeout(() => controlador.abort(), timeoutMs)
    try {
      const respuesta = await hacerFetch(`${base}${ruta}`, { ...init, signal: controlador.signal })
      const datos = await leerJson(respuesta)
      // Solo cuenta como vencido si el cuerpo NO se pudo leer (no un tope que vence justo después).
      return { respuesta, datos, cuerpoVencido: datos === undefined && controlador.signal.aborted }
    } finally {
      clearTimeout(temporizador)
    }
  }

  /** `POST /auth`. Cualquier fallo es `no_creada`: sin token no sale ninguna factura. */
  async function autenticar(): Promise<string> {
    let recibido: Recibido
    try {
      recibido = await pedir('/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Partner-Id': credenciales.partnerId },
        body: JSON.stringify({ username: credenciales.username, access_key: credenciales.accessKey }),
      })
    } catch (err) {
      const motivo = esAbort(err) ? 'timeout' : `red ${codigoDeRed(err) ?? 'desconocida'}`
      throw new ErrorSiigo('no_creada', 'auth', motivo)
    }
    const { respuesta, datos: cuerpo, cuerpoVencido } = recibido
    if (cuerpoVencido) throw new ErrorSiigo('no_creada', 'auth', 'timeout leyendo la respuesta', respuesta.status)
    if (!respuesta.ok) {
      throw new ErrorSiigo('no_creada', 'auth', 'autenticación rechazada', respuesta.status, codigosDeSiigo(cuerpo))
    }
    const accessToken = (cuerpo as { access_token?: unknown })?.access_token
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new ErrorSiigo('no_creada', 'auth', 'respuesta sin access_token', respuesta.status)
    }
    const expiresIn = (cuerpo as { expires_in?: unknown })?.expires_in
    const vigenciaS = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : VIGENCIA_TOKEN_POR_DEFECTO_S
    token = { valor: accessToken, venceEn: ahora() + vigenciaS * 1000 - MARGEN_RENOVACION_MS }
    return accessToken
  }

  /** Token vigente; una sola autenticación en vuelo aunque lleguen llamadas a la vez. */
  async function tokenVigente(forzar = false): Promise<string> {
    if (!forzar && token && ahora() < token.venceEn) return token.valor
    if (forzar) token = null
    autenticando ??= autenticar().finally(() => {
      autenticando = null
    })
    return autenticando
  }

  async function postFactura(cuerpo: CuerpoFacturaSiigo, accessToken: string): Promise<Recibido> {
    try {
      return await pedir('/v1/invoices', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Partner-Id': credenciales.partnerId,
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(cuerpo),
      })
    } catch (err) {
      if (esAbort(err)) throw new ErrorSiigo('ambiguo', 'crear_factura', 'timeout tras enviar la factura')
      const codigo = codigoDeRed(err)
      if (codigo && CODIGOS_ANTES_DE_ENVIAR.has(codigo)) {
        throw new ErrorSiigo('no_creada', 'crear_factura', `red ${codigo} antes de enviar`)
      }
      throw new ErrorSiigo('ambiguo', 'crear_factura', `red ${codigo ?? 'desconocida'} con la factura posiblemente enviada`)
    }
  }

  async function crearFactura(cuerpo: CuerpoFacturaSiigo): Promise<FacturaCreada> {
    let recibido = await postFactura(cuerpo, await tokenVigente())
    if (recibido.respuesta.status === 401) {
      // 401 = Siigo no aceptó el token, no procesó la factura: renovar y repetir una vez.
      recibido = await postFactura(cuerpo, await tokenVigente(true))
    }
    const { respuesta, datos } = recibido
    const { status } = respuesta

    if (respuesta.ok) {
      // 2xx cuyo cuerpo no terminó de llegar: la factura pudo crearse y no sabemos su id.
      if (recibido.cuerpoVencido) {
        throw new ErrorSiigo('ambiguo', 'crear_factura', 'timeout leyendo la respuesta tras enviar la factura', status)
      }
      const id = (datos as { id?: unknown })?.id
      if (typeof id !== 'string' || id === '') {
        throw new ErrorSiigo('ambiguo', 'crear_factura', 'respuesta 2xx sin id legible', status)
      }
      const nombre = (datos as { name?: unknown })?.name
      const numero = (datos as { number?: unknown })?.number
      return {
        id,
        ...(typeof nombre === 'string' && nombre ? { nombre } : {}),
        ...(typeof numero === 'number' ? { numero } : {}),
      }
    }

    // No-2xx: el status manda aunque el cuerpo no terminara de llegar (sin códigos de Siigo).
    const codigos = codigosDeSiigo(datos)
    if (status === 401) throw new ErrorSiigo('no_creada', 'crear_factura', 'token rechazado tras renovarlo', status, codigos)
    if (status === 429) throw new ErrorSiigo('no_creada', 'crear_factura', 'límite de peticiones', status, codigos)
    // 408: el servidor cortó esperando; no hay garantía de que no procesara lo recibido.
    if (status >= 500 || status === 408) {
      throw new ErrorSiigo('ambiguo', 'crear_factura', 'error del servidor tras enviar la factura', status, codigos)
    }
    if (status >= 400) throw new ErrorSiigo('validacion', 'crear_factura', 'factura rechazada por Siigo', status, codigos)
    // 1xx/3xx inesperados: no sabemos qué pasó.
    throw new ErrorSiigo('ambiguo', 'crear_factura', 'respuesta inesperada', status, codigos)
  }

  async function getAutenticado(url: string, accessToken: string): Promise<Recibido> {
    try {
      return await pedir(url, {
        method: 'GET',
        headers: { 'Partner-Id': credenciales.partnerId, Authorization: `Bearer ${accessToken}` },
      })
    } catch (err) {
      const motivo = esAbort(err) ? 'timeout' : `red ${codigoDeRed(err) ?? 'desconocida'}`
      throw new ErrorSiigo('ambiguo', 'consulta', motivo)
    }
  }

  async function consultar(ruta: string, params: ParametrosConsulta = {}): Promise<unknown> {
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()
    const url = query ? `${ruta}?${query}` : ruta
    let recibido = await getAutenticado(url, await tokenVigente())
    if (recibido.respuesta.status === 401) recibido = await getAutenticado(url, await tokenVigente(true))
    const { respuesta, datos, cuerpoVencido } = recibido
    if (!respuesta.ok) {
      throw new ErrorSiigo('ambiguo', 'consulta', 'error HTTP', respuesta.status, codigosDeSiigo(datos))
    }
    if (cuerpoVencido || datos === undefined) throw new ErrorSiigo('ambiguo', 'consulta', 'cuerpo ilegible', respuesta.status)
    return datos
  }

  /** Valida una página del listado contra lo pedido y lo ya visto; lanza ante cualquier rareza. */
  function validarPagina(pagina: PaginaSiigo | null, page: number, total: number | null): asserts pagina is PaginaSiigo & { totalResults: number } {
    // Sin `total_results` no hay forma de saber si el listado está completo.
    if (!pagina || pagina.totalResults === null) throw new ErrorSiigo('ambiguo', 'consulta', 'listado de facturas con forma desconocida')
    if (pagina.pagina !== null && pagina.pagina !== page) throw new ErrorSiigo('ambiguo', 'consulta', 'Siigo devolvió otra página')
    if (total !== null && pagina.totalResults !== total) throw new ErrorSiigo('ambiguo', 'consulta', 'el total cambió durante el listado')
  }

  /**
   * Se cuentan facturas DISTINTAS (por id) contra `total_results`: si Siigo ignorara
   * `page` y repitiera la primera página, contar filas daría un listado «completo»
   * al que le faltan facturas. Tampoco se para por una página corta (Siigo podría
   * topar `page_size` por debajo de lo pedido).
   */
  async function listarFacturas({ creadoDesde }: { creadoDesde: string }): Promise<FacturaListada[]> {
    const vistas = new Map<string, FacturaListada>()
    let total: number | null = null
    for (let page = 1; page <= MAX_PAGINAS_SIIGO; page++) {
      const pagina = leerPagina(await consultar('/v1/invoices', { created_start: creadoDesde, page, page_size: TAMANO_PAGINA_SIIGO }))
      validarPagina(pagina, page, total)
      total = pagina.totalResults
      for (const r of pagina.results) {
        const f = facturaListada(r)
        if (!f) throw new ErrorSiigo('ambiguo', 'consulta', 'factura sin id en el listado')
        vistas.set(f.id, f)
      }
      if (vistas.size >= total) return [...vistas.values()]
      if (pagina.results.length === 0) throw new ErrorSiigo('ambiguo', 'consulta', 'página vacía antes del total anunciado')
    }
    throw new ErrorSiigo('ambiguo', 'consulta', `más de ${MAX_PAGINAS_SIIGO} páginas de facturas: acotar el rango`)
  }

  return { crearFactura, consultar, listarFacturas }
}
