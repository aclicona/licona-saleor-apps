import { describe, expect, it, vi } from 'vitest'
import { type FetchFn, MercadoPagoClient, TIMEOUT_MERCADOPAGO_MS, TIPOS_DE_PAGO_EXCLUIDOS, URL_API_MERCADOPAGO, formatearFechaMercadoPago } from './cliente.js'
import { MercadoPagoBusquedaIncompleta, MercadoPagoHttpError, MercadoPagoRespuestaInvalida, MercadoPagoSinRespuesta, esRechazoDefinitivo } from './error.js'

// Token ficticio evidente: nunca uno real.
const TOKEN = 'TEST-token-ficticio-0000'

const json = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })

type FetchArgs = Parameters<FetchFn>
type FetchDoble = ReturnType<typeof vi.fn<FetchArgs, Promise<Response>>>

const crearFetchDoble = (impl: (...args: FetchArgs) => Promise<Response> = () => Promise.reject(new Error('sin respuesta preparada'))): FetchDoble =>
  vi.fn<FetchArgs, Promise<Response>>(impl)

function clienteCon(...respuestas: Array<Response | Error>) {
  const fetchFn = crearFetchDoble()
  for (const r of respuestas) {
    if (r instanceof Error) fetchFn.mockRejectedValueOnce(r)
    else fetchFn.mockResolvedValueOnce(r)
  }
  return { cliente: new MercadoPagoClient({ accessToken: TOKEN, fetchFn }), fetchFn }
}

const llamada = (fetchFn: FetchDoble, i = 0) => {
  const [url, init] = fetchFn.mock.calls[i]!
  return { url: String(url), init: init!, headers: new Headers(init!.headers), cuerpo: init!.body ? JSON.parse(String(init!.body)) : undefined }
}

const PAGO = {
  id: 1234567890,
  status: 'approved',
  status_detail: 'accredited',
  external_reference: 'ref-1',
  transaction_amount: 120000,
  transaction_amount_refunded: 0,
  currency_id: 'COP',
}

const PREFERENCIA_OK = { id: '202809963-920c288b-4ebb-40be-966f-700250fa5370', init_point: 'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=x' }

const PARAMS_PREFERENCIA = {
  referenciaExterna: 'ref-1',
  titulo: 'Pedido 123',
  importe: 120000,
  moneda: 'COP',
  urlNotificacion: 'https://app.example.test/mercadopago-incoming',
  urlsRetorno: { success: 'https://tienda.example.test/ok', failure: 'https://tienda.example.test/ko', pending: 'https://tienda.example.test/pend' },
  expiraEn: new Date('2026-12-03T10:30:00.000Z'),
  claveIdempotencia: 'idem-pref-1',
}

describe('MercadoPagoClient.crearPreferencia — POST /checkout/preferences (Checkout Pro)', () => {
  it('envía Bearer, idempotencia y el cuerpo documentado; devuelve id e init_point', async () => {
    const { cliente, fetchFn } = clienteCon(json(PREFERENCIA_OK, 201))
    const r = await cliente.crearPreferencia(PARAMS_PREFERENCIA)
    expect(r).toMatchObject(PREFERENCIA_OK)
    const { url, init, headers, cuerpo } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/checkout/preferences`)
    expect(init.method).toBe('POST')
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('x-idempotency-key')).toBe('idem-pref-1')
    expect(headers.get('content-type')).toBe('application/json')
    expect(cuerpo).toEqual({
      items: [{ title: 'Pedido 123', quantity: 1, unit_price: 120000, currency_id: 'COP' }],
      external_reference: 'ref-1',
      notification_url: 'https://app.example.test/mercadopago-incoming',
      back_urls: PARAMS_PREFERENCIA.urlsRetorno,
      auto_return: 'approved',
      expires: true,
      expiration_date_to: '2026-12-03T05:30:00.000-05:00',
      payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }] },
    })
  })

  it('excluye los pagos en efectivo (ticket, atm) y deja PSE y tarjetas (B-2824)', async () => {
    const { cliente, fetchFn } = clienteCon(json(PREFERENCIA_OK, 201))
    await cliente.crearPreferencia(PARAMS_PREFERENCIA)
    const { cuerpo } = llamada(fetchFn)
    const excluidos = (cuerpo as { payment_methods: { excluded_payment_types: { id: string }[] } }).payment_methods.excluded_payment_types.map((t) => t.id)
    expect(excluidos).toEqual(expect.arrayContaining(['ticket', 'atm']))
    for (const permitido of ['bank_transfer', 'credit_card', 'debit_card', 'prepaid_card']) expect(excluidos).not.toContain(permitido)
    expect(cuerpo).not.toHaveProperty('payment_methods.excluded_payment_methods')
    expect(TIPOS_DE_PAGO_EXCLUIDOS).toEqual(['ticket', 'atm'])
  })

  it('sin urlsRetorno no envía back_urls ni auto_return', async () => {
    const { cliente, fetchFn } = clienteCon(json(PREFERENCIA_OK, 201))
    const { urlsRetorno: _omitida, ...sinRetorno } = PARAMS_PREFERENCIA
    await cliente.crearPreferencia(sinRetorno)
    const { cuerpo } = llamada(fetchFn)
    expect(cuerpo).not.toHaveProperty('back_urls')
    expect(cuerpo).not.toHaveProperty('auto_return')
  })

  it.each([
    ['decimales', { importe: 120000.5 }],
    ['otra moneda', { moneda: 'USD' }],
    ['cero', { importe: 0 }],
  ])('importe inválido (%s) lanza sin llamar a la red', async (_caso, cambio) => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.crearPreferencia({ ...PARAMS_PREFERENCIA, ...cambio })).rejects.toThrow()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    ['referencia con caracteres no permitidos', { referenciaExterna: 'ref:1' }],
    ['referencia de más de 64 caracteres', { referenciaExterna: 'a'.repeat(65) }],
    ['notification_url http', { urlNotificacion: 'http://app.example.test/x' }],
    ['notification_url que no es URL', { urlNotificacion: 'no-es-url' }],
    ['back_urls http', { urlsRetorno: { ...PARAMS_PREFERENCIA.urlsRetorno, failure: 'http://tienda.example.test/ko' } }],
  ])('%s lanza sin llamar a la red', async (_caso, cambio) => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.crearPreferencia({ ...PARAMS_PREFERENCIA, ...cambio })).rejects.toThrow()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('acepta una referencia de 64 caracteres con - y _', async () => {
    const { cliente } = clienteCon(json(PREFERENCIA_OK, 201))
    await expect(cliente.crearPreferencia({ ...PARAMS_PREFERENCIA, referenciaExterna: `a-_${'b'.repeat(61)}` })).resolves.toMatchObject({ id: PREFERENCIA_OK.id })
  })

  it('clave de idempotencia vacía lanza sin llamar a la red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.crearPreferencia({ ...PARAMS_PREFERENCIA, claveIdempotencia: ' ' })).rejects.toThrow(/idempotencia/i)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('respuesta 2xx sin init_point → MercadoPagoRespuestaInvalida', async () => {
    const { cliente } = clienteCon(json({ id: 'x' }, 201))
    await expect(cliente.crearPreferencia(PARAMS_PREFERENCIA)).rejects.toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })

  it('400 → MercadoPagoHttpError con status y rechazo definitivo', async () => {
    const { cliente } = clienteCon(json({ message: 'invalid items', error: 'bad_request', status: 400 }, 400))
    const error = await cliente.crearPreferencia(PARAMS_PREFERENCIA).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MercadoPagoHttpError)
    expect((error as MercadoPagoHttpError).status).toBe(400)
    expect(esRechazoDefinitivo(error)).toBe(true)
  })
})

describe('formatearFechaMercadoPago', () => {
  it('ISO 8601 con milisegundos y desfase de Colombia (-05:00), mismo instante', () => {
    const texto = formatearFechaMercadoPago(new Date('2026-01-02T03:04:05.006Z'))
    expect(texto).toBe('2026-01-01T22:04:05.006-05:00')
    expect(new Date(texto).toISOString()).toBe('2026-01-02T03:04:05.006Z')
  })
  it('fecha inválida lanza', () => {
    expect(() => formatearFechaMercadoPago(new Date('x'))).toThrow()
  })
})

describe('MercadoPagoClient.obtenerPago — GET /v1/payments/{id}', () => {
  it('pide el pago con Bearer y sin idempotencia', async () => {
    const { cliente, fetchFn } = clienteCon(json(PAGO))
    await expect(cliente.obtenerPago('1234567890')).resolves.toMatchObject(PAGO)
    const { url, init, headers } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/1234567890`)
    expect(init.method ?? 'GET').toBe('GET')
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.has('x-idempotency-key')).toBe(false)
  })

  it('acepta el id numérico', async () => {
    const { cliente, fetchFn } = clienteCon(json(PAGO))
    await cliente.obtenerPago(1234567890)
    expect(llamada(fetchFn).url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/1234567890`)
  })

  it.each(['../users/me', '12a', '', '1/refunds', -1, 1.5])('id %j que no es un entero positivo lanza sin llamar a la red', async (id) => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.obtenerPago(id as string)).rejects.toThrow(/id de pago/i)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('404 → MercadoPagoHttpError 404', async () => {
    const { cliente } = clienteCon(json({ message: 'Payment not found', status: 404 }, 404))
    await expect(cliente.obtenerPago('1')).rejects.toMatchObject({ name: 'MercadoPagoHttpError', status: 404 })
  })

  it('500 no es rechazo definitivo (estado desconocido)', async () => {
    const { cliente } = clienteCon(json({}, 500))
    const error = await cliente.obtenerPago('1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MercadoPagoHttpError)
    expect(esRechazoDefinitivo(error)).toBe(false)
  })

  it('2xx sin status → MercadoPagoRespuestaInvalida', async () => {
    const { cliente } = clienteCon(json({ id: 1 }))
    await expect(cliente.obtenerPago('1')).rejects.toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })

  it('2xx que no es JSON → MercadoPagoRespuestaInvalida', async () => {
    const { cliente } = clienteCon(new Response('<html>', { status: 200 }))
    await expect(cliente.obtenerPago('1')).rejects.toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })
})

describe('MercadoPagoClient.buscarPagosPorReferencia — GET /v1/payments/search', () => {
  it('filtra por external_reference y vuelve a filtrar en la App por referencia EXACTA', async () => {
    const otro = { ...PAGO, id: 2, external_reference: 'ref-OTRA' }
    const { cliente, fetchFn } = clienteCon(json({ results: [PAGO, otro], paging: { total: 2, limit: 30, offset: 0 } }))
    const pagos = await cliente.buscarPagosPorReferencia('ref-1')
    expect(pagos).toHaveLength(1)
    expect(pagos[0]).toMatchObject({ id: PAGO.id })
    const url = new URL(llamada(fetchFn).url)
    expect(`${url.origin}${url.pathname}`).toBe(`${URL_API_MERCADOPAGO}/v1/payments/search`)
    expect(url.searchParams.get('external_reference')).toBe('ref-1')
    expect(url.searchParams.get('sort')).toBe('date_created')
    expect(url.searchParams.get('criteria')).toBe('desc')
    expect(url.searchParams.has('limit')).toBe(false)
  })

  it('referencia con caracteres fuera de la regla de MP lanza sin llamar a la red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.buscarPagosPorReferencia('a&b=c')).rejects.toThrow(/referencia/i)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('paging.total mayor que los resultados recibidos → MercadoPagoRespuestaInvalida (página incompleta)', async () => {
    const { cliente } = clienteCon(json({ results: [PAGO], paging: { total: 31, limit: 30, offset: 0 } }))
    await expect(cliente.buscarPagosPorReferencia('ref-1')).rejects.toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })

  it('la página incompleta es MercadoPagoBusquedaIncompleta (subclase de respuesta inválida): se distingue por clase (B-2822)', async () => {
    const { cliente } = clienteCon(json({ results: [], paging: { total: 31 } }))
    const err = await cliente.buscarPagosPorReferencia('ref-1').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MercadoPagoBusquedaIncompleta)
    expect(err).toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })

  it('sin coincidencias → []', async () => {
    const { cliente } = clienteCon(json({ results: [], paging: { total: 0 } }))
    await expect(cliente.buscarPagosPorReferencia('ref-1')).resolves.toEqual([])
  })

  it('una fila de ESTA referencia con forma inválida lanza (podría ser el pago aprobado)', async () => {
    const { cliente } = clienteCon(json({ results: [{ ...PAGO, id: 'no-numerico' }], paging: { total: 1 } }))
    await expect(cliente.buscarPagosPorReferencia('ref-1')).rejects.toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })

  it('una fila mal formada de OTRA referencia se descarta', async () => {
    const { cliente } = clienteCon(json({ results: [PAGO, { external_reference: 'ref-OTRA' }, 'basura'], paging: { total: 3 } }))
    await expect(cliente.buscarPagosPorReferencia('ref-1')).resolves.toHaveLength(1)
  })

  it('respuesta sin results array → MercadoPagoRespuestaInvalida (vacío solo si MP lo afirma)', async () => {
    const { cliente } = clienteCon(json({}))
    await expect(cliente.buscarPagosPorReferencia('ref-1')).rejects.toBeInstanceOf(MercadoPagoRespuestaInvalida)
  })

  it('referencia vacía lanza sin llamar a la red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.buscarPagosPorReferencia('')).rejects.toThrow()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('MercadoPagoClient.reembolsar — POST /v1/payments/{id}/refunds', () => {
  it('reembolso total: cuerpo vacío e idempotencia', async () => {
    const { cliente, fetchFn } = clienteCon(json({ id: 99, payment_id: 1, amount: 120000, status: 'approved' }, 201))
    await expect(cliente.reembolsar('1', { claveIdempotencia: 'idem-ref-1' })).resolves.toMatchObject({ id: 99, status: 'approved' })
    const { url, init, headers, cuerpo } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/1/refunds`)
    expect(init.method).toBe('POST')
    expect(headers.get('x-idempotency-key')).toBe('idem-ref-1')
    expect(cuerpo).toEqual({})
  })

  it('reembolso parcial: amount en pesos enteros', async () => {
    const { cliente, fetchFn } = clienteCon(json({ id: 99, amount: 5000, status: 'approved' }, 201))
    await cliente.reembolsar('1', { claveIdempotencia: 'idem-ref-2', importe: 5000, moneda: 'COP' })
    expect(llamada(fetchFn).cuerpo).toEqual({ amount: 5000 })
  })

  it('parcial con decimales lanza sin llamar a la red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.reembolsar('1', { claveIdempotencia: 'k', importe: 10.5, moneda: 'COP' })).rejects.toThrow()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sin clave de idempotencia lanza sin llamar a la red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.reembolsar('1', { claveIdempotencia: '' })).rejects.toThrow(/idempotencia/i)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('MercadoPagoClient.cancelar — PUT /v1/payments/{id} status=cancelled', () => {
  it('envía status cancelled con idempotencia', async () => {
    const { cliente, fetchFn } = clienteCon(json({ ...PAGO, status: 'cancelled' }))
    await expect(cliente.cancelar('1', { claveIdempotencia: 'idem-can-1' })).resolves.toMatchObject({ status: 'cancelled' })
    const { url, init, headers, cuerpo } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/1`)
    expect(init.method).toBe('PUT')
    expect(headers.get('x-idempotency-key')).toBe('idem-can-1')
    expect(cuerpo).toEqual({ status: 'cancelled' })
  })
})

describe('timeout y plazo externo', () => {
  it('cada petición lleva una señal de abort (timeout propio)', async () => {
    const { cliente, fetchFn } = clienteCon(json(PAGO))
    await cliente.obtenerPago('1')
    expect(llamada(fetchFn).init.signal).toBeInstanceOf(AbortSignal)
    expect(TIMEOUT_MERCADOPAGO_MS).toBe(15_000)
  })

  it('un plazo externo ya abortado corta la petición → MercadoPagoSinRespuesta', async () => {
    const fetchFn = crearFetchDoble((_url, init) =>
      init?.signal?.aborted ? Promise.reject(init.signal.reason as Error) : Promise.resolve(json(PAGO)),
    )
    const cliente = new MercadoPagoClient({ accessToken: TOKEN, fetchFn })
    const plazo = AbortSignal.abort(new Error('Plazo global del webhook agotado'))
    await expect(cliente.obtenerPago('1', plazo)).rejects.toBeInstanceOf(MercadoPagoSinRespuesta)
  })

  /** Doble que se queda colgado hasta que su señal se aborta, como `fetch` real. */
  const colgado = () =>
    crearFetchDoble((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error))
    }))

  it('el timeout propio corta una petición colgada → MercadoPagoSinRespuesta abortada', async () => {
    // `AbortSignal.timeout` usa un temporizador interno de Node que los relojes falsos de vitest no controlan.
    const cliente = new MercadoPagoClient({ accessToken: TOKEN, fetchFn: colgado(), timeoutMs: 20 })
    const error = await cliente.obtenerPago('1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MercadoPagoSinRespuesta)
    expect((error as MercadoPagoSinRespuesta).abortada).toBe(true)
  })

  it('un plazo externo que se agota a mitad de la petición la corta', async () => {
    const cliente = new MercadoPagoClient({ accessToken: TOKEN, fetchFn: colgado() })
    const plazo = new AbortController()
    const promesa = cliente.obtenerPago('1', plazo.signal).catch((e: unknown) => e)
    plazo.abort(new Error('Plazo global del webhook agotado'))
    expect(await promesa).toMatchObject({ name: 'MercadoPagoSinRespuesta', abortada: true })
  })

  it('abort mientras se lee el cuerpo → MercadoPagoSinRespuesta, no respuesta inválida', async () => {
    // Como `fetch` real: la respuesta llega, pero el cuerpo se corta con la señal.
    const fetchFn = crearFetchDoble((_url, init) => {
      const cuerpo = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"id":'))
          init.signal?.addEventListener('abort', () => c.error(init.signal?.reason))
        },
      })
      return Promise.resolve(new Response(cuerpo, { status: 200 }))
    })
    const plazo = new AbortController()
    const promesa = new MercadoPagoClient({ accessToken: TOKEN, fetchFn }).obtenerPago('1', plazo.signal).catch((e: unknown) => e)
    await new Promise((r) => setTimeout(r, 5))
    plazo.abort(new Error('Plazo global del webhook agotado'))
    expect(await promesa).toMatchObject({ name: 'MercadoPagoSinRespuesta', abortada: true })
  })

  it('no sigue redirecciones', async () => {
    const { cliente, fetchFn } = clienteCon(json(PAGO))
    await cliente.obtenerPago('1')
    expect(llamada(fetchFn).init.redirect).toBe('error')
  })

  it('no-2xx con cuerpo no JSON (502 en HTML) → MercadoPagoHttpError sin cuerpo', async () => {
    const { cliente } = clienteCon(new Response('<html>Bad Gateway</html>', { status: 502 }))
    const error = await cliente.obtenerPago('1').catch((e: unknown) => e)
    expect(error).toMatchObject({ name: 'MercadoPagoHttpError', status: 502, cuerpo: undefined })
    expect(esRechazoDefinitivo(error)).toBe(false)
  })

  it('error de red → MercadoPagoSinRespuesta (estado desconocido, no rechazo)', async () => {
    const { cliente } = clienteCon(new TypeError('fetch failed'))
    const error = await cliente.reembolsar('1', { claveIdempotencia: 'k' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MercadoPagoSinRespuesta)
    expect(esRechazoDefinitivo(error)).toBe(false)
  })
})

describe('el access token nunca sale en errores', () => {
  it('ni en el mensaje ni en el cuerpo guardado, aunque MP lo devuelva en el error', async () => {
    const { cliente } = clienteCon(json({ message: `invalid token ${TOKEN}`, error: 'unauthorized', status: 401 }, 401))
    const error = await cliente.obtenerPago('1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MercadoPagoHttpError)
    const serializado = JSON.stringify(error) + String(error) + (error as Error).message + JSON.stringify((error as MercadoPagoHttpError).cuerpo)
    expect(serializado).not.toContain(TOKEN)
  })

  it('ni en un error de red', async () => {
    const { cliente } = clienteCon(new TypeError(`fetch failed ${TOKEN}`))
    const error = (await cliente.obtenerPago('1').catch((e: unknown) => e)) as Error
    expect(String(error) + error.message + JSON.stringify(error)).not.toContain(TOKEN)
    expect(error.cause).toBeUndefined()
  })

  it('constructor rechaza un token vacío', () => {
    expect(() => new MercadoPagoClient({ accessToken: '' })).toThrow(/access token/i)
  })
})

describe('MercadoPagoClient.obtenerPreferencia — GET /checkout/preferences/{id} (B-2820)', () => {
  it('pide la preferencia con Bearer y sin idempotencia; devuelve id e init_point', async () => {
    const { cliente, fetchFn } = clienteCon(json({ ...PREFERENCIA_OK, external_reference: 'ref-1' }))
    const r = await cliente.obtenerPreferencia(PREFERENCIA_OK.id)
    expect(r).toMatchObject(PREFERENCIA_OK)
    const { url, init, headers } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/checkout/preferences/${PREFERENCIA_OK.id}`)
    expect(init.method).toBe('GET')
    expect(headers.get('x-idempotency-key')).toBeNull()
  })

  it.each(['', '../v1/payments/1', 'a b', 'x'.repeat(200)])('id con forma imposible (%j) lanza sin llamar a la red', async (id) => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.obtenerPreferencia(id)).rejects.toThrow(TypeError)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('2xx sin init_point → MercadoPagoRespuestaInvalida', async () => {
    const { cliente } = clienteCon(json({ id: PREFERENCIA_OK.id }))
    await expect(cliente.obtenerPreferencia(PREFERENCIA_OK.id)).rejects.toThrow(MercadoPagoRespuestaInvalida)
  })
})

describe('init_point solo de Mercado Pago (B-2820, L-1)', () => {
  it.each([
    'https://www.mercadopago.com.co/checkout/v1/redirect?pref_id=x',
    'https://www.mercadopago.com/mla/checkout/start?pref_id=x',
    'https://sandbox.mercadopago.com/mla/checkout/pay?pref_id=x',
    'https://mercadopago.com.co/x',
  ])('acepta %s', async (init_point) => {
    const { cliente } = clienteCon(json({ id: 'p-1', init_point }, 201))
    await expect(cliente.crearPreferencia(PARAMS_PREFERENCIA)).resolves.toMatchObject({ init_point })
  })

  it.each([
    'http://www.mercadopago.com.co/checkout',
    'https://mercadopago.com.co.atacante.example/x',
    'https://evil.example/www.mercadopago.com',
    'https://xmercadopago.com/x',
    'https://www.mercadopago.com.ar.evil.example/x',
  ])('rechaza %s como respuesta inválida (crear y obtener)', async (init_point) => {
    const { cliente } = clienteCon(json({ id: 'p-1', init_point }, 201), json({ id: 'p-1', init_point }))
    await expect(cliente.crearPreferencia(PARAMS_PREFERENCIA)).rejects.toThrow(MercadoPagoRespuestaInvalida)
    await expect(cliente.obtenerPreferencia('p-1')).rejects.toThrow(MercadoPagoRespuestaInvalida)
  })
})

describe('parte 5 (B-2822): medio del pago y reembolsos de un pago', () => {
  it('obtenerPago expone payment_type_id y payment_method_id', async () => {
    const { cliente } = clienteCon(json({ ...PAGO, payment_type_id: 'ticket', payment_method_id: 'efecty' }))
    await expect(cliente.obtenerPago('1234567890')).resolves.toMatchObject({ payment_type_id: 'ticket', payment_method_id: 'efecty' })
  })

  it('listarReembolsos: GET /v1/payments/{id}/refunds sin idempotencia; devuelve la lista validada', async () => {
    const lista = [
      { id: 11, payment_id: 1, amount: 5000, status: 'approved', date_created: '2026-12-03T07:00:00.000-05:00' },
      { id: 12, payment_id: 1, amount: 3000, status: 'in_process', date_created: '2026-12-03T07:05:00.000-05:00' },
    ]
    const { cliente, fetchFn } = clienteCon(json(lista))
    await expect(cliente.listarReembolsos('1')).resolves.toMatchObject([{ id: 11 }, { id: 12, status: 'in_process' }])
    const { url, init, headers } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/v1/payments/1/refunds`)
    expect(init.method).toBe('GET')
    expect(headers.get('x-idempotency-key')).toBeNull()
  })

  it('listarReembolsos con una respuesta que no es un array → MercadoPagoRespuestaInvalida ([NV]: la forma)', async () => {
    const { cliente } = clienteCon(json({ id: 11, amount: 5000, status: 'approved' }))
    await expect(cliente.listarReembolsos('1')).rejects.toThrow(MercadoPagoRespuestaInvalida)
  })

  it('listarReembolsos con una fila sin id → MercadoPagoRespuestaInvalida (no se descarta: podría ser el reembolso buscado)', async () => {
    const { cliente } = clienteCon(json([{ amount: 5000, status: 'approved' }]))
    await expect(cliente.listarReembolsos('1')).rejects.toThrow(MercadoPagoRespuestaInvalida)
  })

  it('listarReembolsos con id de pago inválido lanza sin red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.listarReembolsos('1/../2')).rejects.toThrow(TypeError)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('MercadoPagoClient.vencerPreferencia — PUT /checkout/preferences/{id} (B-2822, M1)', () => {
  it('envía expires y expiration_date_to = el instante dado (hora de Colombia) con idempotencia', async () => {
    const { cliente, fetchFn } = clienteCon(json(PREFERENCIA_OK))
    await cliente.vencerPreferencia(PREFERENCIA_OK.id, { venceEn: new Date('2026-12-03T12:00:00.000Z'), claveIdempotencia: 'vencer-1' })
    const { url, init, headers, cuerpo } = llamada(fetchFn)
    expect(url).toBe(`${URL_API_MERCADOPAGO}/checkout/preferences/${PREFERENCIA_OK.id}`)
    expect(init.method).toBe('PUT')
    expect(headers.get('x-idempotency-key')).toBe('vencer-1')
    expect(cuerpo).toEqual({ expires: true, expiration_date_to: '2026-12-03T07:00:00.000-05:00' })
  })

  it('id de preferencia inválido lanza sin red', async () => {
    const { cliente, fetchFn } = clienteCon()
    await expect(cliente.vencerPreferencia('a/b', { venceEn: new Date(), claveIdempotencia: 'k' })).rejects.toThrow(TypeError)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('400 → MercadoPagoHttpError', async () => {
    const { cliente } = clienteCon(json({ error: 'invalid_expiration_date_to' }, 400))
    await expect(cliente.vencerPreferencia(PREFERENCIA_OK.id, { venceEn: new Date(), claveIdempotencia: 'k' })).rejects.toThrow(MercadoPagoHttpError)
  })
})
