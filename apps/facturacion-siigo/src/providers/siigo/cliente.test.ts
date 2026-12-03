import { describe, expect, it, vi } from 'vitest'
import {
  ErrorSiigo,
  MARGEN_RENOVACION_MS,
  crearClienteSiigo,
  type CredencialesSiigo,
  type OpcionesClienteSiigo,
} from './cliente.js'
import type { CuerpoFacturaSiigo } from './mapear-factura.js'

const CRED: CredencialesSiigo = {
  apiUrl: 'https://siigo.test/',
  username: 'usuario@prueba',
  accessKey: 'clave-de-prueba',
  partnerId: 'licona-store',
}

const CUERPO: CuerpoFacturaSiigo = {
  document: { id: 1 },
  date: '2026-12-03',
  customer: { identification: '222222222222', branch_office: 0, person_type: 'Person' },
  seller: 2,
  observations: 'Pedido #1001',
  items: [{ code: 'SKU-1', description: 'Producto', quantity: 1, price: 1000, discount: 0, taxes: [] }],
  payments: [{ id: 3, value: 1000, due_date: '2026-12-03' }],
}

const json = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })
const auth = (access_token = 'tok-1', expires_in?: number) =>
  json({ access_token, ...(expires_in ? { expires_in } : {}), token_type: 'Bearer' })
const factura = () => json({ id: 'uuid-1', name: 'FV-1-22', number: 22 }, 201)

function errorDeRed(code: string) {
  return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) })
}

type Paso = Response | Error | ((init: RequestInit) => Promise<Response>)

/** Doble de fetch que responde por orden y registra cada llamada. */
function dobleFetch(...pasos: Paso[]) {
  const llamadas: Array<{ url: string; init: RequestInit }> = []
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    llamadas.push({ url: String(url), init: init ?? {} })
    const paso = pasos.shift()
    if (!paso) throw new Error('doble sin más respuestas')
    if (paso instanceof Error) throw paso
    if (typeof paso === 'function') return paso(init ?? {})
    return paso
  })
  return { fetch: fn as unknown as typeof fetch, llamadas }
}

/** Cabeceras con `status` y un cuerpo que nunca termina; solo el abort de la señal lo corta. */
const cuerpoInterminable = (status: number) => (init: RequestInit) => {
  const flujo = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"id": "uuid-'))
      init.signal?.addEventListener('abort', () => c.error(new DOMException('abortado', 'AbortError')))
    },
  })
  return Promise.resolve(new Response(flujo, { status, headers: { 'Content-Type': 'application/json' } }))
}

const cabeceras = (init: RequestInit) => init.headers as Record<string, string>

async function errorDe(p: Promise<unknown>): Promise<ErrorSiigo> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(ErrorSiigo)
    return e as ErrorSiigo
  }
  throw new Error('se esperaba ErrorSiigo')
}

function cliente(fetchDoble: typeof fetch, extra: Omit<OpcionesClienteSiigo, 'fetch'> = {}) {
  return crearClienteSiigo(CRED, { fetch: fetchDoble, ...extra })
}

describe('cliente de Siigo: autenticación', () => {
  it('autentica con username/access_key, manda Partner-Id en todas y Bearer en la API', async () => {
    const { fetch, llamadas } = dobleFetch(auth('tok-1'), factura())
    const r = await cliente(fetch).crearFactura(CUERPO)

    expect(r).toEqual({ id: 'uuid-1', nombre: 'FV-1-22', numero: 22 })
    expect(llamadas.map((l) => l.url)).toEqual(['https://siigo.test/auth', 'https://siigo.test/v1/invoices'])
    expect(JSON.parse(llamadas[0].init.body as string)).toEqual({ username: 'usuario@prueba', access_key: 'clave-de-prueba' })
    expect(llamadas[0].init.method).toBe('POST')
    for (const l of llamadas) expect(cabeceras(l.init)['Partner-Id']).toBe('licona-store')
    expect(cabeceras(llamadas[0].init).Authorization).toBeUndefined()
    expect(cabeceras(llamadas[1].init).Authorization).toBe('Bearer tok-1')
    expect(JSON.parse(llamadas[1].init.body as string)).toEqual(CUERPO)
  })

  it('reutiliza el token en memoria entre llamadas', async () => {
    const { fetch, llamadas } = dobleFetch(auth('tok-1'), factura(), factura())
    const c = cliente(fetch)
    await c.crearFactura(CUERPO)
    await c.crearFactura(CUERPO)
    expect(llamadas.filter((l) => l.url.endsWith('/auth'))).toHaveLength(1)
  })

  it('renueva el token al vencer expires_in (con margen)', async () => {
    let ahora = 0
    const { fetch, llamadas } = dobleFetch(auth('tok-1', 3600), factura(), auth('tok-2', 3600), factura())
    const c = cliente(fetch, { ahora: () => ahora })
    await c.crearFactura(CUERPO)
    ahora = 3600 * 1000 - MARGEN_RENOVACION_MS + 1
    await c.crearFactura(CUERPO)
    expect(llamadas.filter((l) => l.url.endsWith('/auth'))).toHaveLength(2)
    expect(cabeceras(llamadas[3].init).Authorization).toBe('Bearer tok-2')
  })

  it('sin expires_in el token dura ~24 h', async () => {
    let ahora = 0
    const { fetch, llamadas } = dobleFetch(auth('tok-1'), factura(), factura())
    const c = cliente(fetch, { ahora: () => ahora })
    await c.crearFactura(CUERPO)
    ahora = 23 * 60 * 60 * 1000
    await c.crearFactura(CUERPO)
    expect(llamadas.filter((l) => l.url.endsWith('/auth'))).toHaveLength(1)
  })

  it('una sola autenticación en vuelo con llamadas concurrentes', async () => {
    const { fetch, llamadas } = dobleFetch(auth('tok-1'), factura(), factura())
    const c = cliente(fetch)
    await Promise.all([c.crearFactura(CUERPO), c.crearFactura(CUERPO)])
    expect(llamadas.filter((l) => l.url.endsWith('/auth'))).toHaveLength(1)
  })

  it('ante un 401 renueva el token UNA vez y repite', async () => {
    const { fetch, llamadas } = dobleFetch(auth('tok-1'), json({}, 401), auth('tok-2'), factura())
    const r = await cliente(fetch).crearFactura(CUERPO)
    expect(r.id).toBe('uuid-1')
    expect(cabeceras(llamadas[3].init).Authorization).toBe('Bearer tok-2')
  })

  it('401 persistente tras renovar → no_creada, sin un tercer intento', async () => {
    const { fetch, llamadas } = dobleFetch(auth('tok-1'), json({}, 401), auth('tok-2'), json({}, 401))
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'no_creada', status: 401, operacion: 'crear_factura' })
    expect(e.reintentable).toBe(true)
    expect(llamadas).toHaveLength(4)
  })

  it.each([
    ['credenciales rechazadas', json({ Errors: [{ Code: 'invalid_credentials', Message: 'x' }] }, 401)],
    ['500 en auth', json({}, 500)],
    ['respuesta sin access_token', json({ foo: 1 })],
    ['conexión rechazada', errorDeRed('ECONNRESET')],
  ])('cualquier fallo del POST /auth es no_creada: %s', async (_n, paso) => {
    const { fetch, llamadas } = dobleFetch(paso)
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'no_creada', operacion: 'auth' })
    expect(llamadas).toHaveLength(1)
  })

  it('timeout del POST /auth → no_creada', async () => {
    const colgado = (init: RequestInit) =>
      new Promise<Response>((_r, rechazar) =>
        init.signal?.addEventListener('abort', () => rechazar(new DOMException('abortado', 'AbortError'))),
      )
    const { fetch } = dobleFetch(colgado)
    const e = await errorDe(cliente(fetch, { timeoutMs: 5 }).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'no_creada', operacion: 'auth', motivo: 'timeout' })
  })

  it('el error nunca contiene el token ni la access_key', async () => {
    const { fetch } = dobleFetch(auth('tok-secreto'), json({}, 401), json({}, 401))
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(`${e.message} ${JSON.stringify(e)}`).not.toMatch(/tok-secreto|clave-de-prueba/)
  })
})

describe('cliente de Siigo: clasificación de errores de crearFactura', () => {
  it('429 → no_creada (reintentable)', async () => {
    const { fetch } = dobleFetch(auth(), json({}, 429))
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'no_creada', status: 429 })
    expect(e.reintentable).toBe(true)
  })

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])(
    'fallo de conexión antes de enviar (%s) → no_creada',
    async (codigo) => {
      const { fetch } = dobleFetch(auth(), errorDeRed(codigo))
      const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
      expect(e).toMatchObject({ clase: 'no_creada', operacion: 'crear_factura' })
      expect(e.motivo).toContain(codigo)
    },
  )

  it('conexión cortada a mitad (ECONNRESET) → ambiguo', async () => {
    const { fetch } = dobleFetch(auth(), errorDeRed('ECONNRESET'))
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(e.clase).toBe('ambiguo')
    expect(e.reintentable).toBe(false)
  })

  it('error de red desconocido → ambiguo', async () => {
    const { fetch } = dobleFetch(auth(), new Error('raro'))
    expect((await errorDe(cliente(fetch).crearFactura(CUERPO))).clase).toBe('ambiguo')
  })

  it.each([400, 422, 403, 404])('%i con Errors → validacion con los códigos de Siigo (sin los mensajes)', async (status) => {
    const cuerpo = {
      Errors: [
        { Code: 'invalid_reference', Message: 'El cliente 1020304050 no existe', Params: ['customer'] },
        { Code: 'invalid_total_payments', Message: 'x' },
      ],
    }
    const { fetch } = dobleFetch(auth(), json(cuerpo, status))
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'validacion', status, codigos: ['invalid_reference', 'invalid_total_payments'] })
    expect(e.reintentable).toBe(false)
    expect(e.message).not.toContain('1020304050')
  })

  it('400 sin cuerpo JSON → validacion sin códigos', async () => {
    const { fetch } = dobleFetch(auth(), new Response('mal', { status: 400 }))
    expect(await errorDe(cliente(fetch).crearFactura(CUERPO))).toMatchObject({ clase: 'validacion', codigos: [] })
  })

  it.each([500, 502, 503, 504, 408])('%i tras enviar → ambiguo', async (status) => {
    const { fetch, llamadas } = dobleFetch(auth(), json({}, status))
    const e = await errorDe(cliente(fetch).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'ambiguo', status })
    expect(llamadas).toHaveLength(2)
  })

  it('timeout tras enviar la factura → ambiguo (aborta con AbortController)', async () => {
    let señal: AbortSignal | undefined
    const colgado = (init: RequestInit) =>
      new Promise<Response>((_r, rechazar) => {
        señal = init.signal ?? undefined
        init.signal?.addEventListener('abort', () => rechazar(new DOMException('abortado', 'AbortError')))
      })
    const { fetch } = dobleFetch(auth(), colgado)
    const e = await errorDe(cliente(fetch, { timeoutMs: 5 }).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'ambiguo', operacion: 'crear_factura' })
    expect(señal?.aborted).toBe(true)
  })

  it('2xx con cuerpo que nunca termina → vence el tope leyendo el cuerpo → ambiguo', async () => {
    const { fetch } = dobleFetch(auth(), cuerpoInterminable(201))
    const e = await errorDe(cliente(fetch, { timeoutMs: 5 }).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'ambiguo', operacion: 'crear_factura', status: 201 })
    expect(e.motivo).toMatch(/timeout leyendo/)
  })

  it('400 con cuerpo que nunca termina → vence el tope; el status manda: validacion sin códigos', async () => {
    const { fetch } = dobleFetch(auth(), cuerpoInterminable(400))
    expect(await errorDe(cliente(fetch, { timeoutMs: 5 }).crearFactura(CUERPO))).toMatchObject({ clase: 'validacion', codigos: [] })
  })

  it('POST /auth con cuerpo que nunca termina → no_creada', async () => {
    const { fetch, llamadas } = dobleFetch(cuerpoInterminable(200))
    const e = await errorDe(cliente(fetch, { timeoutMs: 5 }).crearFactura(CUERPO))
    expect(e).toMatchObject({ clase: 'no_creada', operacion: 'auth' })
    expect(llamadas).toHaveLength(1)
  })

  it('2xx sin id → ambiguo (pudo crearse y no sabemos cuál)', async () => {
    const { fetch } = dobleFetch(auth(), json({ name: 'FV-1-1' }, 201))
    expect(await errorDe(cliente(fetch).crearFactura(CUERPO))).toMatchObject({ clase: 'ambiguo', status: 201 })
  })

  it('2xx con solo id: nombre y número opcionales', async () => {
    const { fetch } = dobleFetch(auth(), json({ id: 'uuid-9' }))
    expect(await cliente(fetch).crearFactura(CUERPO)).toEqual({ id: 'uuid-9' })
  })
})
