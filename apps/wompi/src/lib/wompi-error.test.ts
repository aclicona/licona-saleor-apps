import { describe, it, expect } from 'vitest'
import { mensajeDeRechazoReembolso, WompiHttpError } from './wompi-error.js'
import type { MedioConsultado } from './medio-reembolsable.js'

const noAprobada = (texto = 'La transacción no está aprobada') =>
  new WompiHttpError('x', 422, { error: { messages: { transaction_id: [texto] } } })

const credito = (extra: Partial<MedioConsultado> = {}): MedioConsultado => ({
  veredicto: 'credito',
  medio: 'CARD',
  tipoTarjeta: 'CREDIT',
  desembolsada: false,
  ...extra,
})

describe('mensajeDeRechazoReembolso (B-2686)', () => {
  it('crédito liquidado: dice medio y estado, deriva al soporte y no pide reintentar', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), credito({ marca: 'MASTERCARD', desembolsada: true }))
    expect(m).toBe(
      'Wompi no aceptó el reembolso de este pago con tarjeta de crédito Mastercard, aunque ya está liquidado. Gestiónalo con el soporte de Wompi o devuelve el dinero por fuera y regístralo en el pedido. Esta solicitud no movió dinero. Texto de Wompi: transaction_id: La transacción no está aprobada',
    )
    expect(m).not.toMatch(/Reintenta|3 días hábiles/)
  })

  it('crédito no liquidado: conserva los 3 días hábiles y el reintento', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), credito({ marca: 'VISA' }))
    expect(m).toContain('con tarjeta de crédito Visa: aún no está liquidado por Wompi (puede tardar hasta 3 días hábiles')
    expect(m).toContain('Reintenta más adelante. Esta solicitud no movió dinero.')
    expect(m).not.toContain('débito')
  })

  it('tarjeta de tipo desconocido: avisa de que un débito no se reembolsa', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), { veredicto: 'desconocido', medio: 'CARD', desembolsada: false })
    expect(m).toContain('de este pago con tarjeta: aún no está liquidado')
    expect(m).toContain('Si se pagó con tarjeta débito, Wompi no lo reembolsa')
  })

  it('medio desconocido (sin consulta): texto anterior sin inventar medio', () => {
    const m = mensajeDeRechazoReembolso(noAprobada())
    expect(m.startsWith('Wompi rechazó el reembolso del pago: aún no está liquidado')).toBe(true)
    expect(m).toContain('Si se pagó con tarjeta débito')
  })

  it('medio desconocido pero liquidado: no dice «aún no liquidado»', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), { veredicto: 'desconocido', desembolsada: true })
    expect(m).toContain('aunque ya está liquidado')
    expect(m).toContain('Si se pagó con tarjeta débito')
    expect(m).not.toMatch(/Reintenta|3 días hábiles/)
  })

  it('clasifica por la clave, no por el texto, y acota a 512', () => {
    const otraClave = new WompiHttpError('x', 422, { error: { messages: { otro: ['La transacción no está aprobada'] } } })
    expect(mensajeDeRechazoReembolso(otraClave, credito())).toBe('Wompi rechazó la solicitud de reembolso: otro: La transacción no está aprobada')
    const largo = mensajeDeRechazoReembolso(noAprobada('x'.repeat(2000)), credito({ desembolsada: true }))
    expect(largo.length).toBeLessThanOrEqual(512)
    expect(largo).toContain('Esta solicitud no movió dinero.')
  })
})
