// B-430 parte 5 (B-2822): disparador periódico en proceso de la conciliación. Relojes falsos y sin red.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RETRASO_INICIAL_MS, intervaloDeConciliacion, programarConciliacionPeriodica } from './conciliacion-periodica.js'

const MIN = 60_000

function crearLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }
}

describe('intervaloDeConciliacion (MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS)', () => {
  it('ausente o vacío → 15 sin aviso', () => {
    expect(intervaloDeConciliacion({})).toEqual({ minutos: 15, aviso: null })
    expect(intervaloDeConciliacion({ MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS: '  ' })).toEqual({ minutos: 15, aviso: null })
  })

  it("'0' → 0 (apagado) y '5' → 5, sin aviso", () => {
    expect(intervaloDeConciliacion({ MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS: '0' })).toEqual({ minutos: 0, aviso: null })
    expect(intervaloDeConciliacion({ MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS: '5' })).toEqual({ minutos: 5, aviso: null })
  })

  it.each(['abc', '-1', '1.5', '99999', '1e3'])('%s → 15 con aviso que nombra el valor (nunca lanza)', (valor) => {
    const r = intervaloDeConciliacion({ MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS: valor })
    expect(r.minutos).toBe(15)
    expect(r.aviso).toContain(valor)
  })
})

describe('programarConciliacionPeriodica', () => {
  let log: ReturnType<typeof crearLog>
  let registrada: boolean

  const programar = (conciliar: () => Promise<unknown>) =>
    programarConciliacionPeriodica({ conciliar, registrada: () => registrada, intervaloMs: 15 * MIN, retrasoInicialMs: RETRASO_INICIAL_MS, log })

  beforeEach(() => {
    vi.useFakeTimers()
    log = crearLog()
    registrada = true
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('primera corrida tras el retraso inicial y no antes; luego una por intervalo', async () => {
    const conciliar = vi.fn().mockResolvedValue({})
    const p = programar(conciliar)
    await vi.advanceTimersByTimeAsync(RETRASO_INICIAL_MS - 1)
    expect(conciliar).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(conciliar).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3 * 15 * MIN)
    expect(conciliar).toHaveBeenCalledTimes(4)
    p.detener()
  })

  it('App no registrada en Saleor → no concilia, avisa, y corre cuando se registra', async () => {
    const conciliar = vi.fn().mockResolvedValue({})
    registrada = false
    const p = programar(conciliar)
    await vi.advanceTimersByTimeAsync(RETRASO_INICIAL_MS)
    expect(conciliar).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('no está registrada'))
    registrada = true
    await vi.advanceTimersByTimeAsync(15 * MIN)
    expect(conciliar).toHaveBeenCalledTimes(1)
    p.detener()
  })

  it('nunca se solapan: el siguiente tick se arma al TERMINAR la corrida', async () => {
    let resolver!: () => void
    const conciliar = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((res) => (resolver = res)))
      .mockResolvedValue({})
    const p = programar(conciliar)
    await vi.advanceTimersByTimeAsync(RETRASO_INICIAL_MS)
    expect(p.enCurso()).toBe(true)
    await vi.advanceTimersByTimeAsync(45 * MIN)
    expect(conciliar).toHaveBeenCalledTimes(1)
    resolver()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.enCurso()).toBe(false)
    await vi.advanceTimersByTimeAsync(15 * MIN)
    expect(conciliar).toHaveBeenCalledTimes(2)
    p.detener()
  })

  it('una corrida que lanza → log.error y el siguiente tick corre igual', async () => {
    const conciliar = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({})
    const p = programar(conciliar)
    await vi.advanceTimersByTimeAsync(RETRASO_INICIAL_MS)
    expect(log.error).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15 * MIN)
    expect(conciliar).toHaveBeenCalledTimes(2)
    p.detener()
  })

  it('detener() → no más corridas', async () => {
    const conciliar = vi.fn().mockResolvedValue({})
    const p = programar(conciliar)
    await vi.advanceTimersByTimeAsync(RETRASO_INICIAL_MS)
    p.detener()
    await vi.advanceTimersByTimeAsync(5 * 15 * MIN)
    expect(conciliar).toHaveBeenCalledTimes(1)
  })
})
