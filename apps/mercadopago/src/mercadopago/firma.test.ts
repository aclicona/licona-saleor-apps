import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { construirManifiesto, parsearCabeceraFirma, verificarFirmaMercadoPago } from './firma.js'

// Valores ficticios evidentes: ningún secreto real.
const SECRETO = 'secreto-de-prueba-no-real'
const TS = '1704908010'
const REQUEST_ID = 'bb56a2f1-6aae-46ac-982e-9dcd3581d08e'
const DATA_ID = '123456789'

const hmac = (manifiesto: string, secreto = SECRETO) => createHmac('sha256', secreto).update(manifiesto).digest('hex')
const cabecera = (v1: string, ts = TS) => `ts=${ts},v1=${v1}`
const firmaValidaPara = (dataId: string, requestId = REQUEST_ID, ts = TS) =>
  cabecera(hmac(`id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`), ts)

describe('parsearCabeceraFirma — x-signature `ts=…,v1=…`', () => {
  it('extrae ts y v1', () => {
    expect(parsearCabeceraFirma(`ts=${TS},v1=${'a'.repeat(64)}`)).toEqual({ ts: TS, v1: 'a'.repeat(64) })
  })

  it('tolera espacios y orden distinto', () => {
    expect(parsearCabeceraFirma(` v1=${'b'.repeat(64)} , ts=${TS} `)).toEqual({ ts: TS, v1: 'b'.repeat(64) })
  })

  it.each([
    ['vacía', ''],
    ['sin ts', `v1=${'a'.repeat(64)}`],
    ['sin v1', `ts=${TS}`],
    ['sin signo igual', `ts${TS},v1${'a'.repeat(64)}`],
    ['ts duplicado', `ts=${TS},ts=1,v1=${'a'.repeat(64)}`],
    ['v1 duplicado', `ts=${TS},v1=${'a'.repeat(64)},v1=${'b'.repeat(64)}`],
    ['ts no numérico', `ts=abc,v1=${'a'.repeat(64)}`],
    ['v1 no hex', `ts=${TS},v1=${'z'.repeat(64)}`],
    ['v1 corto', `ts=${TS},v1=abcd`],
  ])('mal formada (%s) → null', (_caso, valor) => {
    expect(parsearCabeceraFirma(valor)).toBeNull()
  })
})

describe('construirManifiesto — plantilla documentada', () => {
  it('id:{data.id};request-id:{x-request-id};ts:{ts};', () => {
    expect(construirManifiesto(DATA_ID, REQUEST_ID, TS)).toBe(`id:${DATA_ID};request-id:${REQUEST_ID};ts:${TS};`)
  })

  it('pasa a minúsculas un data.id alfanumérico', () => {
    expect(construirManifiesto('ABC123xyz', REQUEST_ID, TS)).toBe(`id:abc123xyz;request-id:${REQUEST_ID};ts:${TS};`)
  })
})

describe('verificarFirmaMercadoPago', () => {
  const base = { requestId: REQUEST_ID, dataId: DATA_ID, secreto: SECRETO }

  it('firma válida → válida', () => {
    expect(verificarFirmaMercadoPago({ ...base, cabeceraFirma: firmaValidaPara(DATA_ID) })).toEqual({ valido: true })
  })

  it('v1 en mayúsculas también es válida (se compara el digest, no el texto)', () => {
    const v1 = hmac(`id:${DATA_ID};request-id:${REQUEST_ID};ts:${TS};`).toUpperCase()
    expect(verificarFirmaMercadoPago({ ...base, cabeceraFirma: cabecera(v1) })).toEqual({ valido: true })
  })

  it('data.id con mayúsculas: se firma en minúsculas y valida', () => {
    const dataId = 'AbC123'
    expect(verificarFirmaMercadoPago({ ...base, dataId, cabeceraFirma: firmaValidaPara(dataId) })).toEqual({ valido: true })
  })

  it('data.id con mayúsculas firmado SIN pasar a minúsculas → inválida', () => {
    const dataId = 'AbC123'
    const v1 = hmac(`id:${dataId};request-id:${REQUEST_ID};ts:${TS};`)
    expect(verificarFirmaMercadoPago({ ...base, dataId, cabeceraFirma: cabecera(v1) })).toMatchObject({
      valido: false,
      motivo: 'FIRMA_NO_COINCIDE',
    })
  })

  it('firma de otro secreto → inválida', () => {
    const v1 = hmac(`id:${DATA_ID};request-id:${REQUEST_ID};ts:${TS};`, 'otro-secreto')
    expect(verificarFirmaMercadoPago({ ...base, cabeceraFirma: cabecera(v1) })).toMatchObject({
      valido: false,
      motivo: 'FIRMA_NO_COINCIDE',
    })
  })

  it.each([
    ['otro data.id', { dataId: '987654321' }],
    ['otro x-request-id', { requestId: 'otro-request-id' }],
  ])('firma válida pero %s → inválida', (_caso, cambio) => {
    expect(verificarFirmaMercadoPago({ ...base, ...cambio, cabeceraFirma: firmaValidaPara(DATA_ID) })).toMatchObject({
      valido: false,
      motivo: 'FIRMA_NO_COINCIDE',
    })
  })

  it('ts cambiado en la cabecera → inválida', () => {
    const v1 = hmac(`id:${DATA_ID};request-id:${REQUEST_ID};ts:${TS};`)
    expect(verificarFirmaMercadoPago({ ...base, cabeceraFirma: cabecera(v1, '1704908011') })).toMatchObject({
      valido: false,
      motivo: 'FIRMA_NO_COINCIDE',
    })
  })

  it('ts ausente → cabecera mal formada', () => {
    expect(verificarFirmaMercadoPago({ ...base, cabeceraFirma: `v1=${'a'.repeat(64)}` })).toMatchObject({
      valido: false,
      motivo: 'CABECERA_MAL_FORMADA',
    })
  })

  it.each([undefined, '', 'basura', 'ts=1,v1=', ['ts=1', 'v1=2']])('cabecera %j → mal formada o ausente', (valor) => {
    const r = verificarFirmaMercadoPago({ ...base, cabeceraFirma: valor })
    expect(r.valido).toBe(false)
    if (!r.valido) expect(['CABECERA_AUSENTE', 'CABECERA_MAL_FORMADA']).toContain(r.motivo)
  })

  it('v1 de longitud distinta no lanza (timingSafeEqual exige longitudes iguales)', () => {
    expect(() => verificarFirmaMercadoPago({ ...base, cabeceraFirma: cabecera('ab'.repeat(16)) })).not.toThrow()
    expect(verificarFirmaMercadoPago({ ...base, cabeceraFirma: cabecera('ab'.repeat(16)) }).valido).toBe(false)
  })

  it.each([
    ['x-request-id ausente', { requestId: undefined }, 'REQUEST_ID_AUSENTE'],
    ['x-request-id vacío', { requestId: '' }, 'REQUEST_ID_AUSENTE'],
    ['data.id ausente', { dataId: undefined }, 'DATA_ID_AUSENTE'],
    ['data.id vacío', { dataId: '' }, 'DATA_ID_AUSENTE'],
    ['data.id con separador de la plantilla', { dataId: '1;request-id:x' }, 'DATA_ID_INVALIDO'],
    ['secreto vacío', { secreto: '' }, 'SECRETO_AUSENTE'],
  ])('%s → rechazo', (_caso, cambio, motivo) => {
    expect(verificarFirmaMercadoPago({ ...base, ...cambio, cabeceraFirma: firmaValidaPara(DATA_ID) })).toMatchObject({
      valido: false,
      motivo,
    })
  })

  it('el detalle del rechazo nunca incluye el secreto', () => {
    const r = verificarFirmaMercadoPago({ ...base, cabeceraFirma: cabecera('0'.repeat(64)) })
    expect(JSON.stringify(r)).not.toContain(SECRETO)
  })
})
