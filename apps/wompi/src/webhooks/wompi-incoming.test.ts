import { createHash } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// El cliente de Saleor se mockea entero: estos tests son sobre la SEMÁNTICA DE
// ENTREGA (qué código HTTP se le devuelve a Wompi según el fallo), no sobre
// GraphQL. Por eso `clasificarFalloSaleor` vive en otro módulo — así el mock
// del cliente no se lleva por delante la lógica que se está probando.
vi.mock('../lib/saleor-client.js', () => ({
  reportTransactionEvent: vi.fn(),
}))

// B-1900: el handler contrasta el evento con `GET /transactions/{id}` de Wompi antes de reportar.
vi.mock('../lib/wompi-client.js', () => ({ wompiClient: vi.fn() }))

import { reportTransactionEvent } from '../lib/saleor-client.js'
import { wompiClient } from '../lib/wompi-client.js'
import { WompiHttpError } from '../lib/wompi-error.js'
import { VENTANA_FRESCURA_EVENTO_MS } from '../lib/contraste-wompi.js'
import { wompiIncomingHandler } from './wompi-incoming.js'

const reportTransactionEventMock = vi.mocked(reportTransactionEvent)
const wompiClientMock = vi.mocked(wompiClient)
const getTransactionMock = vi.fn()

/** Último evento construido por `crearRequest`: por defecto Wompi "confirma" exactamente lo que dice el evento. */
let transaccionDelEvento: Record<string, unknown> = {}

/** Segundos UNIX de "ahora": los eventos de prueba son frescos salvo que el test pida lo contrario. */
const ahoraUnix = () => Math.floor(Date.now() / 1000)

const SECRET = 'secreto-de-eventos-de-prueba'

/**
 * La referencia que Wompi devuelve en un evento legítimo: el ID global de la
 * transacción de Saleor, `base64("TransactionItem:<uuid>")`, tal y como lo puso
 * `transaction-initialize`. Es el literal medido contra el fork (72 caracteres),
 * no un valor construido con `referenciaParaWompi`: si el formato cambiara,
 * generarlo aquí con la misma función que lo produce dejaría estos tests en
 * verde mientras el camino real se rompe.
 */
const REFERENCIA_SALEOR = 'VHJhbnNhY3Rpb25JdGVtOmEyMGVkNTc2LTNkOGMtNDliMi1iZGUzLTgwYzA3NmExNzUzYg=='

/**
 * Reimplementación INDEPENDIENTE del checksum documentado por Wompi
 * (https://docs.wompi.co/en/docs/colombia/eventos/): SHA-256 sobre la
 * concatenación sin separadores de los valores de `signature.properties`, el
 * `timestamp` (raíz) y el secreto de eventos.
 *
 * Se reimplementa aquí a propósito, sin importar nada de `lib/wompi-signature`:
 * si el test firmara con el mismo código que verifica, un error en el algoritmo
 * se cancelaría consigo mismo y la suite pasaría en verde con la firma
 * equivocada — que es exactamente el bug que se está corrigiendo.
 *
 * El algoritmo en sí se prueba a fondo en `lib/wompi-signature.test.ts`; aquí
 * lo que se prueba es que la verificación es INCONDICIONAL y que un fallo de
 * firma corta antes de tocar Saleor.
 */
function calcularChecksum(evento: EventoDePrueba, secret: string): string {
  const valores = evento.signature.properties.map((ruta) =>
    String(ruta.split('.').reduce<unknown>((acc, clave) => (acc as Record<string, unknown>)?.[clave], evento.data)),
  )
  // Mayúsculas: es como Wompi lo publica, y de paso ejercita que la comparación
  // del handler no dependa de mayúsculas/minúsculas.
  return createHash('sha256')
    .update(valores.join('') + evento.timestamp + secret)
    .digest('hex')
    .toUpperCase()
}

interface EventoDePrueba {
  event?: string
  data: Record<string, unknown>
  timestamp: number
  signature: { properties: string[]; checksum?: string }
}

/** Dónde se coloca el checksum: Wompi lo envía por los dos sitios a la vez. */
type UbicacionChecksum = 'ambos' | 'cabecera' | 'cuerpo'

interface OpcionesPeticion {
  evento?: EventoDePrueba
  checksum?: string
  ubicacion?: UbicacionChecksum
  secret?: string
}

/** B-1374: el contexto lleva el resumen del pago y ni rastro del cuerpo crudo ni de la PII. */
function expectResumenSinPii(contexto: Record<string, unknown>) {
  expect(contexto.rawBody).toBeUndefined()
  expect(contexto.pago).toMatchObject({ estado: expect.any(String), amountInCents: expect.any(Number) })
  const volcado = JSON.stringify(contexto)
  expect(volcado).not.toMatch(/customer_email|customer_data|full_name|@/)
}

/** Doble de FastifyRequest con logger espiable. */
function crearRequest({ evento, checksum, ubicacion = 'ambos', secret = SECRET }: OpcionesPeticion = {}) {
  const base = evento ?? eventoWompi()
  transaccionDelEvento = (base.data?.transaction as Record<string, unknown>) ?? {}
  // Un evento SIN bloque signature no se puede firmar: se deja tal cual para
  // poder probar ese caso degenerado a través del handler.
  const valor = checksum ?? (base.signature ? calcularChecksum(base, secret) : '')

  const cuerpo: EventoDePrueba = base.signature
    ? {
        ...base,
        signature: {
          ...base.signature,
          ...(ubicacion === 'cabecera' ? {} : { checksum: valor }),
        },
      }
    : base
  const rawBody = JSON.stringify(cuerpo)

  // El handler crea un logger hijo con las claves canónicas y escribe por él.
  // El doble devuelve el MISMO objeto de espías desde `child()` para que las
  // aserciones sobre `log.warn`/`log.error` sigan viendo las llamadas, y además
  // acumula los `bindings` para poder comprobar qué claves lleva cada línea.
  const bindings: Record<string, unknown> = {}
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(),
  }
  // La implementación se asigna después y no en el literal: `child` devuelve el
  // propio `log`, y una referencia a sí mismo dentro del inicializador dejaría
  // el tipo en `any` implícito (TS7022) y rompería el build.
  log.child.mockImplementation((nuevos: Record<string, unknown>) => {
    Object.assign(bindings, nuevos)
    return log
  })

  const req = {
    rawBody,
    body: cuerpo,
    headers: ubicacion === 'cuerpo' ? {} : { 'x-event-checksum': valor },
    log,
  }

  return { req: req as unknown as FastifyRequest, log, rawBody, bindings }
}

/** Doble de FastifyReply que registra el status y el cuerpo enviados. */
function crearReply() {
  const captura: { status: number; payload: unknown } = { status: 200, payload: undefined }

  const reply = {
    status(codigo: number) {
      captura.status = codigo
      return reply
    },
    send(payload: unknown) {
      captura.payload = payload
      return reply
    },
  }

  return { reply: reply as unknown as FastifyReply, captura }
}

function eventoWompi(
  overrides: Partial<{ id: string; status: string; reference: string; amount_in_cents: number }> = {},
): EventoDePrueba {
  return {
    event: 'transaction.updated',
    data: {
      transaction: {
        id: 'wompi-txn-12345',
        status: 'APPROVED',
        reference: REFERENCIA_SALEOR,
        amount_in_cents: 12_000_000,
        ...overrides,
      },
    },
    timestamp: ahoraUnix(),
    signature: {
      properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'],
    },
  }
}

/** Respuesta feliz por defecto de `transactionEventReport`. */
function resultadoOk(overrides: Partial<{ alreadyProcessed: boolean; errors: unknown[] }> = {}) {
  return {
    alreadyProcessed: false,
    transactionId: REFERENCIA_SALEOR,
    errors: [],
    ...overrides,
  } as Awaited<ReturnType<typeof reportTransactionEvent>>
}

/** Imita el `ClientError` de graphql-request para un status HTTP dado. */
function errorHttpSaleor(status: number) {
  return Object.assign(new Error(`Saleor respondió ${status}`), {
    response: { status, errors: [] },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.WOMPI_EVENTS_SECRET = SECRET
  getTransactionMock.mockImplementation(async () => ({ currency: 'COP', ...transaccionDelEvento }))
  wompiClientMock.mockReturnValue({ getTransaction: getTransactionMock } as unknown as ReturnType<typeof wompiClient>)
})

afterEach(() => {
  delete process.env.WOMPI_EVENTS_SECRET
})

describe('wompiIncomingHandler — verificación de firma', () => {
  it('rechaza con 401 una firma inválida y NO llama a Saleor', () => {
    const { req } = crearRequest({ checksum: 'A'.repeat(64) })
    const { reply, captura } = crearReply()

    return wompiIncomingHandler(req, reply).then(() => {
      expect(captura.status).toBe(401)
      expect(reportTransactionEventMock).not.toHaveBeenCalled()
    })
  })

  it('rechaza con 401 una firma calculada con otro secreto', async () => {
    const { req } = crearRequest({ secret: 'secreto-del-atacante' })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('rechaza con 401 cuando no viene checksum por ningún lado', async () => {
    const { req } = crearRequest({ checksum: '' })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('acepta el checksum recibido SOLO por la cabecera X-Event-Checksum', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req } = crearRequest({ ubicacion: 'cabecera' })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
  })

  it('acepta el checksum recibido SOLO por signature.checksum del cuerpo', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req } = crearRequest({ ubicacion: 'cuerpo' })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
  })

  it('rechaza con 401 si se manipula el timestamp firmado', async () => {
    // El timestamp entra literalmente en la cadena firmada, así que reusar un
    // checksum legítimo con otro timestamp tiene que romper la verificación.
    const evento = eventoWompi()
    const checksumLegitimo = calcularChecksum(evento, SECRET)
    const { req } = crearRequest({
      evento: { ...evento, timestamp: 1_799_999_999 },
      checksum: checksumLegitimo,
    })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('rechaza con 401 si se manipula el importe manteniendo el checksum legítimo', async () => {
    // El escenario que de verdad importa: alguien reenvía un evento real con el
    // importe inflado. `amount_in_cents` está en signature.properties, así que
    // el checksum deja de cuadrar.
    const evento = eventoWompi()
    const checksumLegitimo = calcularChecksum(evento, SECRET)
    const { req } = crearRequest({ evento: eventoWompi({ amount_in_cents: 1 }), checksum: checksumLegitimo })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('registra el motivo del rechazo para distinguir un ataque de un cambio de formato de Wompi', async () => {
    const { req, log } = crearRequest({ evento: { ...eventoWompi(), signature: undefined as never } })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(log.warn).toHaveBeenCalled()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('SIN_BLOQUE_SIGNATURE')
  })

  it('verifica INCONDICIONALMENTE: sin WOMPI_EVENTS_SECRET un POST anónimo sigue dando 401', async () => {
    // Regresión del agujero original: la verificación iba envuelta en
    // `if (secret && ...)`, así que con la variable vacía cualquier POST
    // anónimo podía reportar un CHARGE_SUCCESS y marcar pagada una orden impaga.
    delete process.env.WOMPI_EVENTS_SECRET

    const { req } = crearRequest({ checksum: '' })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('verifica INCONDICIONALMENTE: sin secreto, ni siquiera un evento bien formado pasa', async () => {
    // Sin secreto no hay nada contra qué verificar; el lado seguro es 401,
    // nunca "no puedo comprobarlo, lo doy por bueno".
    delete process.env.WOMPI_EVENTS_SECRET

    const { req } = crearRequest({ secret: '' })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })
})

describe('wompiIncomingHandler — contraste con la API de Wompi y frescura (B-1900)', () => {
  const HORA = 3_600
  const txnReal = (o: Record<string, unknown> = {}) => ({
    id: 'wompi-txn-12345',
    status: 'APPROVED',
    reference: REFERENCIA_SALEOR,
    amount_in_cents: 12_000_000,
    currency: 'COP',
    ...o,
  })

  async function procesar(opts: Parameters<typeof crearRequest>[0] = {}) {
    const { req, log } = crearRequest(opts)
    const { reply, captura } = crearReply()
    await wompiIncomingHandler(req, reply)
    return { captura, log }
  }

  it('informa el medio de pago de la transacción REAL de Wompi (B-2862)', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())
    getTransactionMock.mockResolvedValue(
      txnReal({ payment_method_type: 'CARD', payment_method: { extra: { brand: 'VISA', last_four: '4242', card_type: 'CREDIT' } } }),
    )

    await procesar()

    expect(reportTransactionEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethodDetails: { card: { name: 'Visa crédito', brand: 'Visa', lastDigits: '4242' } } }),
    )
  })

  it('tarjeta sin vencimiento: log info con solo nombres de campos, sin valores (B-2874)', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())
    getTransactionMock.mockResolvedValue(
      txnReal({
        payment_method_type: 'CARD',
        payment_method: { extra: { brand: 'MASTERCARD', last_four: '5100', card_type: 'CREDIT', card_holder: 'Ana Pérez' } },
      }),
    )

    const { log } = await procesar()

    const llamada = log.info.mock.calls.find(([, mensaje]) => String(mensaje).includes('B-2874'))
    expect(llamada?.[0]).toEqual({
      referencia: REFERENCIA_SALEOR,
      clavesExtra: ['brand', 'card_holder', 'card_type', 'last_four'],
      expMonth: 'ausente',
      expYear: 'ausente',
    })
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('Ana Pérez')
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
  })

  it('tarjeta con vencimiento completo: no emite el log de diagnóstico (B-2874)', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())
    getTransactionMock.mockResolvedValue(
      txnReal({
        payment_method_type: 'CARD',
        payment_method: { extra: { brand: 'VISA', last_four: '4242', exp_month: '06', exp_year: '29' } },
      }),
    )

    const { log } = await procesar()

    expect(JSON.stringify(log.info.mock.calls)).not.toContain('B-2874')
  })

  it('sin medio en la transacción real no manda paymentMethodDetails', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())
    getTransactionMock.mockResolvedValue(txnReal())

    await procesar()

    expect(reportTransactionEventMock.mock.calls[0][0]).not.toHaveProperty('paymentMethodDetails')
  })

  it('caso legítimo: consulta la transacción por id y reporta', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())
    getTransactionMock.mockResolvedValue(txnReal())

    const { captura } = await procesar()

    expect(getTransactionMock).toHaveBeenCalledWith('wompi-txn-12345')
    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
  })

  it('reference manipulada: la transacción real tiene OTRA reference -> 401 y no reporta', async () => {
    getTransactionMock.mockResolvedValue(txnReal({ reference: 'otra-referencia-real' }))

    const { captura, log } = await procesar()

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
    const contexto = log.error.mock.calls[0]?.[0] ?? log.fatal.mock.calls[0]?.[0] ?? log.warn.mock.calls[0]?.[0]
    expect(contexto).toMatchObject({ motivo: 'REFERENCE_DISTINTA' })
    expect(JSON.stringify(contexto)).not.toMatch(/customer_email|full_name|@/)
  })

  it('importe distinto -> 401 y no reporta', async () => {
    getTransactionMock.mockResolvedValue(txnReal({ amount_in_cents: 100 }))

    const { captura } = await procesar()

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('moneda distinta de COP -> 401 y no reporta', async () => {
    getTransactionMock.mockResolvedValue(txnReal({ currency: 'USD' }))

    const { captura } = await procesar()

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('estado distinto (evento APPROVED, Wompi dice DECLINED) -> 401 y no reporta', async () => {
    getTransactionMock.mockResolvedValue(txnReal({ status: 'DECLINED' }))

    const { captura } = await procesar()

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('id inexistente en Wompi (404) -> 401 y no reporta', async () => {
    getTransactionMock.mockRejectedValue(new WompiHttpError('Wompi 404', 404))

    const { captura } = await procesar()

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it.each([
    ['red', new TypeError('fetch failed')],
    ['timeout', new DOMException('timeout', 'TimeoutError')],
    ['5xx', new WompiHttpError('Wompi 503', 503)],
    ['429', new WompiHttpError('Wompi 429', 429)],
    ['credenciales de la App (401)', new WompiHttpError('Wompi 401', 401)],
  ])('fallo al contrastar (%s) -> 500 para que Wompi reintente, sin reportar', async (_n, error) => {
    getTransactionMock.mockRejectedValue(error)

    const { captura } = await procesar()

    expect(captura.status).toBe(500)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('evento más viejo que la ventana de frescura -> 401, sin consultar a Wompi ni reportar', async () => {
    const viejo = ahoraUnix() - Math.floor(VENTANA_FRESCURA_EVENTO_MS / 1000) - HORA
    const { captura } = await procesar({ evento: { ...eventoWompi(), timestamp: viejo } })

    expect(captura.status).toBe(401)
    expect(getTransactionMock).not.toHaveBeenCalled()
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('evento con timestamp muy en el futuro -> 401', async () => {
    const { captura } = await procesar({ evento: { ...eventoWompi(), timestamp: ahoraUnix() + HORA } })

    expect(captura.status).toBe(401)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('reintento dentro de la ventana (23 h) sigue aceptándose', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())
    const { captura } = await procesar({ evento: { ...eventoWompi(), timestamp: ahoraUnix() - 23 * HORA } })

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
  })

  it('la referencia ajena (no ID de Saleor) sigue sin consultar a Wompi', async () => {
    await procesar({ evento: eventoWompi({ reference: 'no-es-un-id-de-saleor' }) })

    expect(getTransactionMock).not.toHaveBeenCalled()
  })
})

describe('wompiIncomingHandler — camino feliz', () => {
  it('responde 200 y reporta a Saleor con el pspReference correcto', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
    expect(reportTransactionEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        // El pspReference DEBE ser el id de Wompi: es estable entre reintentos
        // y es la clave con la que Saleor deduplica del lado servidor.
        pspReference: 'wompi-txn-12345',
        // El transactionId es la referencia decodificada y verificada, no el
        // campo crudo del evento: el valor coincide, pero lo que se afirma es
        // que pasó por la validación.
        transactionId: REFERENCIA_SALEOR,
        type: 'CHARGE_SUCCESS',
      }),
    )
  })

  it('convierte los centavos de Wompi a COP con centsToCop, sin lógica inline', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req } = crearRequest({ evento: eventoWompi({ amount_in_cents: 1999 }) })
    const { reply } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(reportTransactionEventMock).toHaveBeenCalledWith(expect.objectContaining({ amount: 19.99 }))
  })

  it('mapea un DECLINED de Wompi a CHARGE_FAILURE', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req } = crearRequest({ evento: eventoWompi({ status: 'DECLINED' }) })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'CHARGE_FAILURE' }))
  })
})

describe('wompiIncomingHandler — secuencia APPROVED → VOIDED (B-411)', () => {
  // B-3445: este mismo mapa cubre un VOIDED que llegue días después de una devolución hecha por el soporte de Wompi.
  it('reporta el void como CHARGE_FAILURE con el MISMO pspReference que el cobro aprobado', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    for (const status of ['APPROVED', 'VOIDED']) {
      const { req } = crearRequest({ evento: eventoWompi({ status }) })
      const { reply, captura } = crearReply()
      await wompiIncomingHandler(req, reply)
      expect(captura.status).toBe(200)
    }

    expect(reportTransactionEventMock).toHaveBeenCalledTimes(2)
    const [aprobado, anulado] = reportTransactionEventMock.mock.calls.map(([arg]) => arg)
    expect(aprobado).toMatchObject({ type: 'CHARGE_SUCCESS', pspReference: 'wompi-txn-12345' })
    // CHARGE_FAILURE (no CANCEL_*) y mismo pspReference: así Saleor revierte el
    // cobro aprobado. Cambiar cualquiera de los dos deja la orden pagada tras un void.
    expect(anulado).toMatchObject({ type: 'CHARGE_FAILURE', pspReference: aprobado.pspReference })
    expect(anulado.transactionId).toBe(aprobado.transactionId)
  })
})

describe('wompiIncomingHandler — devolución hecha por el soporte de Wompi (B-3445)', () => {
  const refundsAprobado = [{ id: 'r-soporte-1', status: 'APPROVED' }]

  it('transaction.updated APPROVED con refunds[] aprobado sigue siendo solo CHARGE_SUCCESS (alreadyProcessed, ningún evento de reembolso)', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk({ alreadyProcessed: true }))
    const evento = eventoWompi({ status: 'APPROVED' })
    ;(evento.data.transaction as Record<string, unknown>).refunds = refundsAprobado

    const { req } = crearRequest({ evento })
    const { reply, captura } = crearReply()
    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
    expect(reportTransactionEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CHARGE_SUCCESS', pspReference: 'wompi-txn-12345' }),
    )
    const tipos = reportTransactionEventMock.mock.calls.map(([arg]) => (arg as { type: string }).type)
    expect(tipos.some((t) => t.startsWith('REFUND_'))).toBe(false)
  })

  it('un VOIDED días después de la devolución se reporta como CHARGE_FAILURE con el mismo pspReference', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      reportTransactionEventMock.mockResolvedValue(resultadoOk())
      for (const [status, dias] of [['APPROVED', 0], ['VOIDED', 3]] as const) {
        vi.setSystemTime(new Date('2026-12-15T12:00:00Z').getTime() + dias * 86_400_000)
        const evento = eventoWompi({ status })
        ;(evento.data.transaction as Record<string, unknown>).refunds = refundsAprobado
        const { req } = crearRequest({ evento })
        const { reply, captura } = crearReply()
        await wompiIncomingHandler(req, reply)
        expect(captura.status).toBe(200)
      }
    } finally {
      vi.useRealTimers()
    }
    const [aprobado, anulado] = reportTransactionEventMock.mock.calls.map(([arg]) => arg)
    expect(aprobado).toMatchObject({ type: 'CHARGE_SUCCESS', pspReference: 'wompi-txn-12345' })
    expect(anulado).toMatchObject({ type: 'CHARGE_FAILURE', pspReference: 'wompi-txn-12345' })
  })

  it.each(['REFUNDED', 'PARTIALLY_REFUNDED'])(
    'el estado no documentado %s responde 200 con info y sin reportar a Saleor',
    async (status) => {
      const { req, log } = crearRequest({ evento: eventoWompi({ status }) })
      const { reply, captura } = crearReply()
      await wompiIncomingHandler(req, reply)

      expect(captura.status).toBe(200)
      expect(reportTransactionEventMock).not.toHaveBeenCalled()
      expect(JSON.stringify(log.info.mock.calls)).toContain(status)
    },
  )
})

describe('wompiIncomingHandler — fallo tardío de otro intento con la misma reference (B-1916)', () => {
  // Candado de contrato, no de defecto: Saleor recalcula la transacción agrupando los eventos por
  // `psp_reference` (transaction_item_calculations.py del fork), así que un CHARGE_FAILURE con OTRO
  // pspReference no revierte el CHARGE_SUCCESS del intento aprobado. Por eso el handler NO consulta
  // otras transacciones de la reference ni filtra el fallo tardío: lo reporta tal cual con su propio id.
  it('reporta el DECLINED tardío de OTRO txn.id con su propio pspReference y no toca el del APPROVED', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const eventos = [
      eventoWompi({ id: 'wompi-txn-B', status: 'APPROVED' }),
      eventoWompi({ id: 'wompi-txn-A', status: 'DECLINED' }),
    ]
    for (const evento of eventos) {
      // `crearRequest` deja `getTransaction` coherente con el evento (contraste de B-1900).
      const { req } = crearRequest({ evento })
      const { reply, captura } = crearReply()
      await wompiIncomingHandler(req, reply)
      expect(captura.status).toBe(200)
    }

    expect(reportTransactionEventMock).toHaveBeenCalledTimes(2)
    const [aprobado, fallido] = reportTransactionEventMock.mock.calls.map(([arg]) => arg)
    expect(aprobado).toMatchObject({ type: 'CHARGE_SUCCESS', pspReference: 'wompi-txn-B' })
    expect(fallido).toMatchObject({ type: 'CHARGE_FAILURE', pspReference: 'wompi-txn-A' })
    expect(fallido.transactionId).toBe(aprobado.transactionId)
    expect(fallido.pspReference).not.toBe(aprobado.pspReference)
    // Solo se contrasta cada txn.id con Wompi; no hay búsqueda de otras transacciones por reference.
    expect(getTransactionMock.mock.calls.map(([id]) => id)).toEqual(['wompi-txn-B', 'wompi-txn-A'])
  })
})

describe('wompiIncomingHandler — fallos transitorios (500, Wompi debe reintentar)', () => {
  it('responde 500 cuando la llamada a Saleor da timeout', async () => {
    reportTransactionEventMock.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )

    const { req } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    // 200 aquí perdería para siempre la confirmación de un pago real: Wompi
    // daría el evento por entregado y no reintentaría.
    expect(captura.status).toBe(500)
  })

  it('responde 500 cuando falla la red contra Saleor', async () => {
    const errorRed = new TypeError('fetch failed')
    Object.assign(errorRed, { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
    reportTransactionEventMock.mockRejectedValue(errorRed)

    const { req } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(500)
  })

  it('responde 500 cuando Saleor devuelve 500', async () => {
    reportTransactionEventMock.mockRejectedValue(errorHttpSaleor(500))

    const { req } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(500)
  })

  it('responde 500 cuando Saleor devuelve 429 (rate limit)', async () => {
    reportTransactionEventMock.mockRejectedValue(errorHttpSaleor(429))

    const { req } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(500)
  })

  it('responde 500 y loguea a nivel error cuando el token de la App es inválido (401)', async () => {
    reportTransactionEventMock.mockRejectedValue(errorHttpSaleor(401))

    const { req, log } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    // El evento es válido; la instancia está rota. Un humano rota el token y
    // el siguiente reintento de Wompi entra solo — por eso 500 y no 200.
    expect(captura.status).toBe(500)
    expect(log.error).toHaveBeenCalled()
    expect(JSON.stringify(log.error.mock.calls)).toContain('SALEOR_APP_TOKEN')
    expect(String(log.error.mock.calls.at(-1)?.[1])).toMatch(/revisi[oó]n humana/i) // B-1090/B-1113
  })

  it('responde 500 y loguea a nivel error cuando Saleor deniega el permiso (403)', async () => {
    reportTransactionEventMock.mockRejectedValue(errorHttpSaleor(403))

    const { req, log } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(500)
    expect(log.error).toHaveBeenCalled()
  })
})

describe('wompiIncomingHandler — fallos permanentes (200, ningún reintento converge)', () => {
  it('responde 200 y loguea a nivel crítico ante INCORRECT_DETAILS', async () => {
    reportTransactionEventMock.mockResolvedValue(
      resultadoOk({
        errors: [
          { field: 'pspReference', message: 'Providing different amount is not allowed.', code: 'INCORRECT_DETAILS' },
        ],
      }),
    )

    const { req, log, bindings } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    // Permanente por definición: el payload que Wompi reintentaría es el mismo
    // que Saleor acaba de rechazar. Pedir reintento sería un bucle infinito.
    expect(captura.status).toBe(200)
    expect(log.fatal).toHaveBeenCalled()

    // El log crítico lleva el resumen del pago (referencia, estado, importe y
    // fecha), NO el payload crudo: trae PII del cliente (B-1374).
    const [contexto, mensaje] = log.fatal.mock.calls[0] as [Record<string, unknown>, string]
    expectResumenSinPii(contexto)
    expect(mensaje).toContain('INCORRECT_DETAILS')
    // El pspReference ya no se repite a mano en cada contexto: lo lleva el
    // logger hijo, así que va en TODA línea del handler, no solo en esta.
    expect(bindings.pspReference).toBe('wompi-txn-12345')
  })

  it('responde 200 y loguea a nivel CRÍTICO cuando Saleor no conoce la transacción de un pago aprobado', async () => {
    // La severidad la decide el importe en riesgo, no el código de error: un
    // CHARGE_SUCCESS con NOT_FOUND es un cobro que Wompi ya confirmó y que no se
    // va a acreditar en ninguna orden. Es dinero perdido, igual que
    // INCORRECT_DETAILS, y tiene que despertar a alguien.
    reportTransactionEventMock.mockResolvedValue(
      resultadoOk({
        errors: [{ field: 'id', message: "Couldn't resolve to an object.", code: 'NOT_FOUND' }],
      }),
    )

    const { req, log } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(log.fatal).toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()

    // El payload crudo es la única prueba de qué se recibió exactamente, y sin
    // él la revisión humana empieza a ciegas.
    const [contexto, mensaje] = log.fatal.mock.calls[0] as [Record<string, unknown>, string]
    expectResumenSinPii(contexto)
    expect(mensaje).toContain('NOT_FOUND')
  })

  it('responde 200 y loguea a nivel warn, sin marcador de revisión humana, cuando Saleor no conoce la transacción de un pago RECHAZADO', async () => {
    // Mismo código de error, otra severidad: un CHARGE_FAILURE huérfano no mueve
    // dinero. Subirlo a fatal ahogaría las alertas que sí lo son. B-1113: tampoco es
    // error ni lleva «revisión humana» (transacción ajena: nada que un humano acredite).
    reportTransactionEventMock.mockResolvedValue(
      resultadoOk({
        errors: [{ field: 'id', message: "Couldn't resolve to an object.", code: 'NOT_FOUND' }],
      }),
    )

    const { req, log } = crearRequest({ evento: eventoWompi({ status: 'DECLINED' }) })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(log.warn).toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()
    expect(log.fatal).not.toHaveBeenCalled()
    expect(String(log.warn.mock.calls.at(-1)?.[1])).not.toMatch(/revisi[oó]n humana/i)
  })

  it('responde 200 y loguea a nivel error ante cualquier otro error de negocio', async () => {
    reportTransactionEventMock.mockResolvedValue(
      resultadoOk({ errors: [{ field: 'amount', message: 'Invalid amount.', code: 'INVALID' }] }),
    )

    const { req, log } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(log.error).toHaveBeenCalled()
    expect(String(log.error.mock.calls.at(-1)?.[1])).toMatch(/revisi[oó]n humana/i) // B-1090/B-1113
  })

  it('responde 200 y loguea a nivel crítico cuando el importe de Wompi es corrupto', async () => {
    const { req, log } = crearRequest({ evento: eventoWompi({ amount_in_cents: 1999.5 }) })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    // Un importe fraccionario en centavos es un payload corrupto o manipulado:
    // no se reporta a Saleor un importe inventado y no se pide reintento.
    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
    expect(log.fatal).toHaveBeenCalled()
  })

  it('responde 200 sin llamar a Saleor cuando el evento no trae data.transaction', async () => {
    // Firma VÁLIDA pero sin transacción. `signature.properties` puede variar
    // entre eventos según la doc de Wompi, así que un evento legítimo puede
    // firmar campos que no son los de una transacción: aquí se firma `nequi`
    // para que el 401 no enmascare el camino que se quiere probar.
    const { req } = crearRequest({
      evento: {
        event: 'nequi_token.updated',
        data: { nequi: { status: 'APPROVED' } },
        timestamp: 1_700_000_000, signature: { properties: ['nequi.status'] },
      },
    })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })
})

describe('wompiIncomingHandler — referencia que no es un ID de transacción de Saleor', () => {
  // El cuerpo lo manda Wompi, no esta App: la referencia puede venir de una
  // cuenta de comercio compartida con otra integración, de una transacción de
  // prueba creada a mano en el panel o de un cruce de entornos. Reportarla a
  // Saleor solo produce un NOT_FOUND mudo que no dice de qué se trata.

  it('NO llama a Saleor y responde 200 cuando la referencia es basura y el pago está APROBADO', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req, log } = crearRequest({
      evento: eventoWompi({ reference: 'referencia-de-otra-integracion' }),
    })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    // Lo que importa: la mutación no se lanza siquiera. Antes se lanzaba y se
    // comía un NOT_FOUND genérico, indistinguible de una transacción borrada.
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
    // 200 porque ningún reintento converge: Wompi reenviaría la misma referencia.
    expect(captura.status).toBe(200)

    // Dinero cobrado sin destino en Saleor: mismo trato que INCORRECT_DETAILS,
    // fatal y con el payload crudo como prueba.
    expect(log.fatal).toHaveBeenCalled()
    const [contexto] = log.fatal.mock.calls[0] as [Record<string, unknown>, string]
    expectResumenSinPii(contexto)
    expect(contexto.referencia).toBe('referencia-de-otra-integracion')
  })

  it('NO llama a Saleor y se queda en warn cuando la referencia es basura y el pago está RECHAZADO', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req, log } = crearRequest({
      evento: eventoWompi({ status: 'DECLINED', reference: 'referencia-de-otra-integracion' }),
    })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(reportTransactionEventMock).not.toHaveBeenCalled()
    expect(captura.status).toBe(200)

    // Sin dinero en juego esto es ruido esperable de una cuenta compartida. Un
    // fatal incondicional lo convertiría en páginas a un humano de madrugada y
    // acabaría con nadie mirando los fatal de verdad.
    expect(log.warn).toHaveBeenCalled()
    expect(log.fatal).not.toHaveBeenCalled()
  })

  it('descarta un base64 válido que decodifica a otro tipo de Saleor', async () => {
    // `base64("Checkout:1")` decodifica limpiamente: una comprobación que solo
    // mirara "¿es base64?" lo dejaría pasar. Un id de checkout no resuelve en
    // transactionEventReport.
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req } = crearRequest({ evento: eventoWompi({ reference: 'Q2hlY2tvdXQ6MQ==' }) })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(reportTransactionEventMock).not.toHaveBeenCalled()
    expect(captura.status).toBe(200)
  })

  it('sigue reportando a Saleor con el ID correcto cuando la referencia es legítima', async () => {
    // Contrapeso de los dos anteriores: la validación tiene que dejar pasar el
    // camino feliz intacto. Un filtro que rechazara de más sería peor que el
    // fallo que evita — perdería confirmaciones de pagos reales.
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req, log } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).toHaveBeenCalledTimes(1)
    expect(reportTransactionEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: REFERENCIA_SALEOR, type: 'CHARGE_SUCCESS' }),
    )
    expect(log.fatal).not.toHaveBeenCalled()
  })

  it('lleva el transactionId en la correlación de TODA línea del evento legítimo', async () => {
    // El logger hijo se construye con `camposDeCorrelacionWompi`: la referencia
    // validada cierra el hilo que antes se cortaba justo en el salto que
    // confirma el dinero.
    reportTransactionEventMock.mockResolvedValue(resultadoOk())

    const { req, bindings } = crearRequest()
    const { reply } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(bindings.transactionId).toBe(REFERENCIA_SALEOR)
    expect(bindings.pspReference).toBe('wompi-txn-12345')
  })
})

describe('wompiIncomingHandler — estados de Wompi sin mapeo', () => {
  it('responde 200 sin llamar a Saleor cuando el estado es PENDING', async () => {
    const { req } = crearRequest({ evento: eventoWompi({ status: 'PENDING' }) })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
  })

  it('registra el estado LITERAL para poder detectar estados nuevos de Wompi leyendo logs', async () => {
    const { req, log } = crearRequest({ evento: eventoWompi({ status: 'ESTADO_QUE_WOMPI_AUN_NO_TIENE' }) })
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(reportTransactionEventMock).not.toHaveBeenCalled()
    expect(log.info).toHaveBeenCalled()
    expect(JSON.stringify(log.info.mock.calls)).toContain('ESTADO_QUE_WOMPI_AUN_NO_TIENE')
  })
})

describe('wompiIncomingHandler — idempotencia del lado servidor', () => {
  it('responde 200 y deja registro cuando Saleor devuelve alreadyProcessed', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk({ alreadyProcessed: true }))

    const { req, log, bindings } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)

    // Evidencia observable de que la semántica funciona: Wompi reintentó,
    // Saleor reconoció el evento previo y no duplicó nada. Es un camino sano
    // (info, no warn) pero tiene que quedar registrado con pspReference y tipo.
    expect(log.info).toHaveBeenCalled()
    const registro = JSON.stringify(log.info.mock.calls)
    expect(registro).toContain('CHARGE_SUCCESS')
    expect(registro).toContain('alreadyProcessed')
    expect(bindings.pspReference).toBe('wompi-txn-12345')
  })

  it('no registra alreadyProcessed cuando el evento sí era nuevo', async () => {
    reportTransactionEventMock.mockResolvedValue(resultadoOk({ alreadyProcessed: false }))

    const { req, log } = crearRequest()
    const { reply, captura } = crearReply()

    await wompiIncomingHandler(req, reply)

    expect(captura.status).toBe(200)
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('alreadyProcessed')
  })
})
