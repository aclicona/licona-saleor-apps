import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  cerrarHuerfanasSinCobro,
  seleccionarHuerfanas,
  MAX_CIERRES_POR_CORRIDA,
  MENSAJE_SIN_COBRO,
  type ConsultorWompiReferencia,
  type LectorHuerfanasSaleor,
} from './conciliacion-huerfanas.js'
import type { ReportadorSaleor } from './conciliacion.js'
import type { TransaccionConAccionRequerida } from './saleor-client.js'
import { WompiClient, type WompiTransaction } from './wompi-client.js'

const AHORA = new Date('2026-12-02T12:00:00Z')
const VENTANA = { desde: new Date('2026-12-01T12:00:00Z'), hasta: AHORA }
const TTL_MS = 30 * 60_000
const APP = 'App:1'
const hace = (min: number) => new Date(AHORA.getTime() - min * 60_000).toISOString()
const nuestra = { __typename: 'App', id: APP }

function crearLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }
}

function huerfana(parcial: Partial<TransaccionConAccionRequerida> = {}): TransaccionConAccionRequerida {
  return {
    id: 'TransactionItem:1',
    pspReference: '',
    createdAt: hace(120),
    createdBy: nuestra,
    chargedAmount: 0,
    authorizedAmount: 0,
    chargePendingAmount: 0,
    events: [
      { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(90), amount: 50000, createdBy: nuestra },
    ],
    ...parcial,
  }
}

function lector(ts: TransaccionConAccionRequerida[]): LectorHuerfanasSaleor {
  return { listarTransaccionesConAccionRequerida: vi.fn().mockResolvedValue({ appId: APP, transacciones: ts }) }
}

function saleor(resultado: Record<string, unknown> = {}): ReportadorSaleor {
  return { reportar: vi.fn().mockResolvedValue({ alreadyProcessed: false, transactionId: 'T', errors: [], ...resultado }) }
}

function wompi(respuesta: Partial<WompiTransaction>[] | Error = []): ConsultorWompiReferencia {
  return {
    findTransactionsByReferenceEstricta: vi.fn((reference: string): Promise<WompiTransaction[]> => {
      if (respuesta instanceof Error) return Promise.reject(respuesta)
      return Promise.resolve(
        respuesta.map((t): WompiTransaction => ({
          id: 'w-1', status: 'PENDING', amount_in_cents: 5000000, currency: 'COP', payment_method_type: 'PSE', ...t, reference,
        })),
      )
    }),
  }
}

async function correr(
  ts: TransaccionConAccionRequerida[],
  { w = wompi(), s = saleor(), log = crearLog(), l = lector(ts) } = {},
) {
  const r = await cerrarHuerfanasSinCobro({ saleorLector: l, wompi: w, saleor: s, ventana: VENTANA, ahora: AHORA, ttlMs: TTL_MS, log })
  return { r, s, w, log }
}

afterEach(() => {
  delete process.env.WOMPI_REFERENCIA_CODIFICADA
})

describe('cerrarHuerfanasSinCobro (B-2804)', () => {
  it('cierra con CHARGE_FAILURE la huérfana vencida cuando Wompi responde vacío', async () => {
    const { r, s, log } = await correr([huerfana()])
    expect(s.reportar).toHaveBeenCalledTimes(1)
    expect(s.reportar).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: 'TransactionItem:1', type: 'CHARGE_FAILURE', amount: 50000 }),
    )
    expect(r).toMatchObject({ candidatas: 1, cerradas: 1, yaCerradas: 0, conRastro: 0, sinComprobar: 0, errores: 0, errorApi: false })
    expect(log.warn).toHaveBeenCalled()
  })

  it('usa pspReference sintético y mensaje fijo', async () => {
    const { s } = await correr([huerfana()])
    expect(s.reportar).toHaveBeenCalledWith(
      expect.objectContaining({ pspReference: 'sin-cobro:TransactionItem:1', message: MENSAJE_SIN_COBRO }),
    )
    expect(MENSAJE_SIN_COBRO).toBe('Wompi no registró ningún cobro para esta transacción')
  })

  it('el psp sintético usa la referencia codificada si WOMPI_REFERENCIA_CODIFICADA está activa', async () => {
    process.env.WOMPI_REFERENCIA_CODIFICADA = 'true'
    const { s } = await correr([huerfana()])
    const codificada = Buffer.from('TransactionItem:1', 'utf8').toString('base64url')
    expect(s.reportar).toHaveBeenCalledWith(expect.objectContaining({ pspReference: `sin-cobro:${codificada}` }))
  })

  it('busca en Wompi la referencia en los dos formatos antes de cerrar', async () => {
    const { w } = await correr([huerfana()])
    const consultadas = (w.findTransactionsByReferenceEstricta as ReturnType<typeof vi.fn>).mock.calls.map(([ref]) => ref)
    expect(consultadas).toEqual(
      expect.arrayContaining(['TransactionItem:1', Buffer.from('TransactionItem:1', 'utf8').toString('base64url')]),
    )
  })

  it('usa el importe del último CHARGE_ACTION_REQUIRED', async () => {
    const t = huerfana({
      events: [
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(100), amount: 40000, createdBy: nuestra },
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(90), amount: 45000, createdBy: nuestra },
      ],
    })
    const { s } = await correr([t])
    expect(s.reportar).toHaveBeenCalledWith(expect.objectContaining({ amount: 45000 }))
  })

  it('no cierra si la búsqueda en Wompi lanza', async () => {
    const { r, s, log } = await correr([huerfana()], { w: wompi(new Error('Wompi 503')) })
    expect(s.reportar).not.toHaveBeenCalled()
    expect(r).toMatchObject({ candidatas: 1, cerradas: 0, sinComprobar: 1 })
    expect(log.error).toHaveBeenCalled()
  })

  it('no cierra si la búsqueda falla solo para uno de los dos formatos', async () => {
    const w: ConsultorWompiReferencia = {
      findTransactionsByReferenceEstricta: vi.fn()
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('Wompi 503')),
    }
    const { r, s } = await correr([huerfana()], { w })
    expect(s.reportar).not.toHaveBeenCalled()
    expect(r.sinComprobar).toBe(1)
  })

  it('no cierra si Wompi devuelve una transacción con esa referencia', async () => {
    const { r, s } = await correr([huerfana()], { w: wompi([{ id: 'w-9' }]) })
    expect(s.reportar).not.toHaveBeenCalled()
    expect(r).toMatchObject({ candidatas: 1, cerradas: 0, conRastro: 1 })
  })

  it('no cierra antes del TTL medido desde el último evento', async () => {
    // createdAt de la transacción muy viejo, pero el último evento es de hace 10 min (< 30 min de TTL).
    const t = huerfana({
      createdAt: hace(600),
      events: [
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(500), amount: 50000, createdBy: nuestra },
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(10), amount: 50000, createdBy: nuestra },
      ],
    })
    const { r, s, w } = await correr([t])
    expect(s.reportar).not.toHaveBeenCalled()
    expect(w.findTransactionsByReferenceEstricta).not.toHaveBeenCalled()
    expect(r.candidatas).toBe(0)
  })

  it('ignora transacciones con pspReference, con CHARGE_SUCCESS o de otra App', async () => {
    const conPsp = huerfana({ id: 'T-psp', pspReference: 'w-123' })
    const conPspEnEvento = huerfana({
      id: 'T-psp-evento',
      events: [
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(90), amount: 50000, createdBy: nuestra },
        { type: 'INFO', pspReference: 'w-7', createdAt: hace(80), amount: 0, createdBy: nuestra },
      ],
    })
    const cobrada = huerfana({
      id: 'T-cobrada',
      events: [
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(90), amount: 50000, createdBy: nuestra },
        { type: 'CHARGE_SUCCESS', pspReference: '', createdAt: hace(80), amount: 50000, createdBy: nuestra },
      ],
    })
    const ajena = huerfana({ id: 'T-ajena', createdBy: { __typename: 'App', id: 'App:2' } })
    const deUsuario = huerfana({ id: 'T-usuario', createdBy: { __typename: 'User' } })
    const sinAccionRequerida = huerfana({
      id: 'T-sin-ar',
      events: [{ type: 'CHARGE_FAILURE', pspReference: '', createdAt: hace(90), amount: 50000, createdBy: nuestra }],
    })
    const { r, s, w } = await correr([conPsp, conPspEnEvento, cobrada, ajena, deUsuario, sinAccionRequerida])
    expect(s.reportar).not.toHaveBeenCalled()
    expect(w.findTransactionsByReferenceEstricta).not.toHaveBeenCalled()
    expect(r.candidatas).toBe(0)
  })

  it('ignora transacciones con importe cobrado, autorizado o pendiente de cobro', async () => {
    const ts = [
      huerfana({ id: 'T-cobrado', chargedAmount: 50000 }),
      huerfana({ id: 'T-autorizado', authorizedAmount: 50000 }),
      huerfana({ id: 'T-pendiente', chargePendingAmount: 50000 }),
    ]
    const { r, s, w } = await correr(ts)
    expect(s.reportar).not.toHaveBeenCalled()
    expect(w.findTransactionsByReferenceEstricta).not.toHaveBeenCalled()
    expect(r.candidatas).toBe(0)
  })

  describe('con el cliente real de Wompi (fetch simulado)', () => {
    afterEach(() => { vi.unstubAllGlobals() })
    const cliente = () => new WompiClient({ publicKey: 'pub_test_key', privateKey: 'prv_test_key', integrityKey: 'k' })
    const respuesta200 = (body: unknown) => vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(body) })

    it('200 con cuerpo sin data → sinComprobar, no cierra', async () => {
      vi.stubGlobal('fetch', respuesta200({}))
      const { r, s } = await correr([huerfana()], { w: cliente() })
      expect(s.reportar).not.toHaveBeenCalled()
      expect(r).toMatchObject({ cerradas: 0, sinComprobar: 1 })
    })

    it('filas que no coinciden con la referencia (filtro ignorado) → sinComprobar, no cierra', async () => {
      vi.stubGlobal('fetch', respuesta200({ data: [{ id: 'w-x', reference: 'de-otro-comprador', amount_in_cents: 1, status: 'APPROVED' }] }))
      const { r, s } = await correr([huerfana()], { w: cliente() })
      expect(s.reportar).not.toHaveBeenCalled()
      expect(r).toMatchObject({ cerradas: 0, sinComprobar: 1 })
    })

    it('data vacío en los dos formatos → cierra', async () => {
      vi.stubGlobal('fetch', respuesta200({ data: [] }))
      const { r } = await correr([huerfana()], { w: cliente() })
      expect(r).toMatchObject({ cerradas: 1, sinComprobar: 0 })
    })
  })

  it('sin el id de esta App no cierra nada', async () => {
    const l: LectorHuerfanasSaleor = {
      listarTransaccionesConAccionRequerida: vi.fn().mockResolvedValue({ appId: undefined, transacciones: [huerfana()] }),
    }
    const { r, s } = await correr([], { l })
    expect(s.reportar).not.toHaveBeenCalled()
    expect(r.candidatas).toBe(0)
  })

  it('no vuelve a cerrar una ya cerrada', async () => {
    const cerrada = huerfana({
      events: [
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(90), amount: 50000, createdBy: nuestra },
        { type: 'CHARGE_FAILURE', pspReference: 'sin-cobro:TransactionItem:1', createdAt: hace(60), amount: 50000, createdBy: nuestra },
      ],
    })
    const { r, s } = await correr([cerrada])
    expect(s.reportar).not.toHaveBeenCalled()
    expect(r.candidatas).toBe(0)
  })

  it('Saleor responde alreadyProcessed → cuenta yaCerradas', async () => {
    const { r } = await correr([huerfana()], { s: saleor({ alreadyProcessed: true }) })
    expect(r).toMatchObject({ cerradas: 0, yaCerradas: 1 })
  })

  it('Saleor rechaza o falla el reporte → errores, sin lanzar', async () => {
    const rechazo = await correr([huerfana()], { s: saleor({ errors: [{ field: null, message: 'x', code: 'INVALID' }] }) })
    expect(rechazo.r).toMatchObject({ cerradas: 0, errores: 1 })
    const caido = await correr([huerfana()], { s: { reportar: vi.fn().mockRejectedValue(new Error('red')) } })
    expect(caido.r).toMatchObject({ cerradas: 0, errores: 1 })
  })

  it('un fallo al listar en Saleor no lanza', async () => {
    const l: LectorHuerfanasSaleor = { listarTransaccionesConAccionRequerida: vi.fn().mockRejectedValue(new Error('Saleor caído')) }
    const { r, log } = await correr([], { l })
    expect(r).toMatchObject({ candidatas: 0, cerradas: 0, errorApi: true })
    expect(log.error).toHaveBeenCalled()
  })

  it(`cierra como mucho ${MAX_CIERRES_POR_CORRIDA} por corrida y avisa del resto`, async () => {
    const muchas = Array.from({ length: MAX_CIERRES_POR_CORRIDA + 3 }, (_, i) => huerfana({ id: `TransactionItem:${i}` }))
    const { r, s, log } = await correr(muchas)
    expect(s.reportar).toHaveBeenCalledTimes(MAX_CIERRES_POR_CORRIDA)
    expect(r.candidatas).toBe(MAX_CIERRES_POR_CORRIDA + 3)
    expect(r.cerradas).toBe(MAX_CIERRES_POR_CORRIDA)
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ pendientes: 3 }), expect.any(String))
  })

  it('pide a Saleor las transacciones desde el inicio de la ventana', async () => {
    const l = lector([])
    await correr([], { l })
    expect(l.listarTransaccionesConAccionRequerida).toHaveBeenCalledWith(expect.objectContaining({ desde: VENTANA.desde }))
  })
})

describe('seleccionarHuerfanas', () => {
  it('justo en el TTL ya es huérfana; un ms antes no', () => {
    const enElLimite = huerfana({
      events: [{ type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(30), amount: 1, createdBy: nuestra }],
    })
    expect(seleccionarHuerfanas([enElLimite], { appId: APP, ahora: AHORA, ttlMs: TTL_MS })).toHaveLength(1)
    expect(seleccionarHuerfanas([enElLimite], { appId: APP, ahora: AHORA, ttlMs: TTL_MS + 1 })).toHaveLength(0)
  })

  it.each([
    ['CANCEL_FAILURE', 'sin-psp:anulacion-fallida:6f1c2a4e-0000-4000-8000-000000000001'],
    ['REFUND_FAILURE', 'sin-psp:reembolso-fallido:6f1c2a4e-0000-4000-8000-000000000002'],
  ])('un %s con referencia sintética de fallo no es rastro de cobro: sigue huérfana (B-2879)', (type, psp) => {
    const conFallo = huerfana({
      events: [
        { type: 'CHARGE_ACTION_REQUIRED', pspReference: '', createdAt: hace(90), amount: 50000, createdBy: nuestra },
        { type, pspReference: psp, createdAt: hace(60), amount: 50000, createdBy: nuestra },
      ],
    })
    expect(seleccionarHuerfanas([conFallo], { appId: APP, ahora: AHORA, ttlMs: TTL_MS })).toHaveLength(1)
  })
})

describe('devolución manual por soporte de Wompi (B-3445)', () => {
  it('la transacción de staff `devolucion-manual-<nº>-<fecha>` no es candidata a huérfana', () => {
    const staff = { __typename: 'User', id: 'User:7' }
    const manual = huerfana({
      id: 'TransactionItem:manual',
      pspReference: 'devolucion-manual-4-20261215',
      createdBy: staff,
      events: [
        { type: 'REFUND_SUCCESS', pspReference: 'devolucion-manual-4-20261215', createdAt: hace(90), amount: 50000, createdBy: staff },
      ],
    })
    const sinPspPropio = huerfana({ ...manual, pspReference: '' })
    const opciones = { appId: APP, ahora: AHORA, ttlMs: TTL_MS }
    expect(seleccionarHuerfanas([manual, sinPspPropio], opciones)).toEqual([])
  })
})
