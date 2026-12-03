import { describe, expect, it } from 'vitest'
import { ESTADOS_PAGO, resultadoParaEstado } from './estados.js'

describe('resultadoParaEstado — estado de un pago de Mercado Pago → evento de transacción de Saleor', () => {
  it.each([
    ['approved', 'CHARGE_SUCCESS'],
    ['pending', 'CHARGE_ACTION_REQUIRED'],
    ['in_process', 'CHARGE_ACTION_REQUIRED'],
    ['authorized', 'CHARGE_ACTION_REQUIRED'],
    // B-430 (ruling de Fable): un rechazo no cierra la transacción, el comprador puede reintentar en Checkout Pro.
    ['rejected', 'CHARGE_ACTION_REQUIRED'],
    ['cancelled', 'CHARGE_FAILURE'],
    ['refunded', 'REFUND_SUCCESS'],
  ])('%s → %s', (estado, evento) => {
    expect(resultadoParaEstado(estado)).toEqual({ tipo: 'evento', evento, estado })
  })

  it.each(['in_mediation', 'charged_back'])('%s no se traduce solo: pide revisión humana', (estado) => {
    expect(resultadoParaEstado(estado)).toEqual({ tipo: 'revision-humana', estado })
  })

  it.each(['APPROVED', 'aprobado', '', 'unknown', ' approved'])('estado desconocido %j → desconocido, nunca un evento', (estado) => {
    expect(resultadoParaEstado(estado)).toEqual({ tipo: 'desconocido', estado })
  })

  it.each([undefined, null, 1, {}, ['approved']])('valor que no es texto (%j) → desconocido', (valor) => {
    expect(resultadoParaEstado(valor)).toMatchObject({ tipo: 'desconocido' })
  })

  it('no confunde propiedades heredadas con estados', () => {
    expect(resultadoParaEstado('constructor')).toMatchObject({ tipo: 'desconocido' })
    expect(resultadoParaEstado('__proto__')).toMatchObject({ tipo: 'desconocido' })
  })

  it('cada estado documentado tiene una decisión explícita (ninguno cae en desconocido)', () => {
    for (const estado of ESTADOS_PAGO) expect(resultadoParaEstado(estado).tipo).not.toBe('desconocido')
  })

  it('solo produce tipos de evento que ya usa apps/wompi', () => {
    const usados = new Set(['CHARGE_SUCCESS', 'CHARGE_FAILURE', 'CHARGE_ACTION_REQUIRED', 'REFUND_SUCCESS'])
    for (const estado of ESTADOS_PAGO) {
      const r = resultadoParaEstado(estado)
      if (r.tipo === 'evento') expect(usados.has(r.evento)).toBe(true)
    }
  })
})
