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

const PSP = '12084641-1791286722-99200'
const MOTIVO = 'transaction_id: La transacción no está aprobada'
const CREDITO_TEXTO =
  `Wompi aún no tiene activas las devoluciones automáticas a tarjeta de crédito: esta solicitud no movió dinero. Pide la devolución al soporte de Wompi con el id de transacción ${PSP} (WhatsApp +57 322 280 4391 o su formulario de soporte, días hábiles de 8 a.m. a 5 p.m.). El dinero llega hasta 15 días hábiles después de que Wompi confirme. Cuando confirme, regístrala en el pedido como devolución manual. Texto de Wompi: ${MOTIVO}`
const INSTRUCCION_FINAL = 'regístrala en el pedido como devolución manual.'

describe('mensajeDeRechazoReembolso (B-2686, B-3445)', () => {
  it('crédito liquidado: deriva al soporte de Wompi con el id de transacción', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), credito({ marca: 'MASTERCARD', desembolsada: true }), PSP)
    expect(m).toBe(CREDITO_TEXTO)
  })

  it('crédito no liquidado: mismo texto que liquidado, sin reintento ni 3 días hábiles', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), credito({ marca: 'VISA' }), PSP)
    expect(m).toBe(CREDITO_TEXTO)
    expect(m).not.toMatch(/aunque ya está liquidado|Reintenta|3 días hábiles/)
  })

  it('tarjeta de tipo desconocido: variante con crédito y débito', () => {
    const m = mensajeDeRechazoReembolso(noAprobada(), { veredicto: 'desconocido', medio: 'CARD', desembolsada: false }, PSP)
    expect(m).toContain('Wompi rechazó el reembolso y esta solicitud no movió dinero.')
    expect(m).toContain(`con el id de transacción ${PSP} (WhatsApp +57 322 280 4391 o su formulario, días hábiles de 8 a.m. a 5 p.m.; hasta 15 días hábiles)`)
    expect(m).toContain('Si fue con tarjeta débito, devuelve por transferencia; confírmalo antes en el panel de Wompi.')
    expect(m).not.toMatch(/aunque ya está liquidado|Reintenta|3 días hábiles/)
  })

  it('medio desconocido (sin consulta) y liquidado o no: misma variante de desconocido', () => {
    const sinConsulta = mensajeDeRechazoReembolso(noAprobada(), undefined, PSP)
    const liquidado = mensajeDeRechazoReembolso(noAprobada(), { veredicto: 'desconocido', desembolsada: true }, PSP)
    expect(sinConsulta).toBe(liquidado)
    expect(sinConsulta.startsWith('Wompi rechazó el reembolso y esta solicitud no movió dinero.')).toBe(true)
    expect(sinConsulta).not.toMatch(/aunque ya está liquidado|Reintenta|3 días hábiles/)
  })

  it('sin pspReference usa «el id de transacción del pago»', () => {
    expect(mensajeDeRechazoReembolso(noAprobada(), credito())).toContain('con el id de transacción del pago (')
  })

  it('el pspReference se sanea a [A-Za-z0-9_-] y 64 caracteres', () => {
    const raro = mensajeDeRechazoReembolso(noAprobada(), credito(), 'ab c<script>1_2-3 "x"')
    expect(raro).toContain('con el id de transacción abcscript1_2-3x (')
    const largo = mensajeDeRechazoReembolso(noAprobada(), credito(), 'a'.repeat(100))
    expect(largo).toContain(`el id de transacción ${'a'.repeat(64)} (`)
    expect(largo).not.toContain('a'.repeat(65))
  })

  it('clasifica por la clave, no por el texto', () => {
    const otraClave = new WompiHttpError('x', 422, { error: { messages: { otro: ['La transacción no está aprobada'] } } })
    expect(mensajeDeRechazoReembolso(otraClave, credito(), PSP)).toBe('Wompi rechazó la solicitud de reembolso: otro: La transacción no está aprobada')
  })

  it('acota a 512 recortando solo la cola «Texto de Wompi», con la instrucción íntegra', () => {
    const psp40 = 'p'.repeat(40)
    for (const consulta of [credito({ desembolsada: true }), credito()]) {
      const m = mensajeDeRechazoReembolso(noAprobada('x'.repeat(2000)), consulta, psp40)
      expect(m.length).toBeLessThanOrEqual(512)
      expect(m).toContain(INSTRUCCION_FINAL)
      expect(m).toContain('Texto de Wompi: transaction_id:')
    }
    const motivo200 = mensajeDeRechazoReembolso(noAprobada('y'.repeat(200)), credito(), psp40)
    expect(motivo200.length).toBeLessThanOrEqual(512)
    expect(motivo200).toContain(INSTRUCCION_FINAL)
  })

  it('la variante de desconocido también cabe en 512 con su instrucción íntegra', () => {
    const m = mensajeDeRechazoReembolso(noAprobada('x'.repeat(2000)), { veredicto: 'desconocido', desembolsada: false }, 'p'.repeat(40))
    expect(m.length).toBeLessThanOrEqual(512)
    expect(m).toContain('confírmalo antes en el panel de Wompi.')
  })

  it('amount_in_cents y otros 4xx no cambian', () => {
    const importe = new WompiHttpError('x', 422, { error: { messages: { amount_in_cents: ['Monto inválido'] } } })
    expect(mensajeDeRechazoReembolso(importe, credito(), PSP)).toContain('Wompi rechazó el reembolso por el importe')
    const otro = new WompiHttpError('x', 400, { error: { messages: { foo: ['bar'] } } })
    expect(mensajeDeRechazoReembolso(otro, credito(), PSP)).toBe('Wompi rechazó la solicitud de reembolso: foo: bar')
  })
})
