import { describe, expect, it } from 'vitest'
import { ErrorDeConfiguracion, VARIABLES_REQUERIDAS, cargarConfig } from './config.js'

const TOKEN = 'APP_USR-token-que-no-debe-aparecer'
const SECRETO = 'secreto-de-webhook-que-no-debe-aparecer'
const PUBLICA = 'APP_USR-llave-publica-de-prueba'

const COMPLETA = {
  MERCADOPAGO_ACTIVA: 'true',
  MERCADOPAGO_ACCESS_TOKEN: TOKEN,
  MERCADOPAGO_WEBHOOK_SECRET: SECRETO,
  MERCADOPAGO_PUBLIC_KEY: PUBLICA,
}

function errorDe(env: NodeJS.ProcessEnv): ErrorDeConfiguracion {
  try {
    cargarConfig(env)
  } catch (e) {
    if (e instanceof ErrorDeConfiguracion) return e
    throw e
  }
  throw new Error('cargarConfig no lanzó')
}

describe('interruptor MERCADOPAGO_ACTIVA', () => {
  it('ausente: apagada y arranca aunque no haya ninguna variable de Mercado Pago', () => {
    expect(cargarConfig({})).toEqual({ activa: false })
  })

  it('"false" o vacío: apagada sin aviso', () => {
    expect(cargarConfig({ MERCADOPAGO_ACTIVA: 'false' })).toEqual({ activa: false })
    expect(cargarConfig({ MERCADOPAGO_ACTIVA: '' })).toEqual({ activa: false })
  })

  it.each(['TRUE', 'True', '1', 'si', 'yes', ' true', 'true '])(
    '"%s" no es el literal true: apagada, con aviso, aunque la config esté completa',
    (v) => {
      const config = cargarConfig({ ...COMPLETA, MERCADOPAGO_ACTIVA: v })
      expect(config.activa).toBe(false)
      expect(config).toHaveProperty('aviso')
    },
  )

  it('el aviso no repite el valor recibido', () => {
    const config = cargarConfig({ MERCADOPAGO_ACTIVA: 'valor-raro-123' })
    expect(JSON.stringify(config)).not.toContain('valor-raro-123')
  })
})

describe('App activa', () => {
  it('con todo presente devuelve la config tipada', () => {
    expect(cargarConfig(COMPLETA)).toEqual({
      activa: true,
      mercadopago: { accessToken: TOKEN, webhookSecret: SECRETO, publicKey: PUBLICA },
    })
  })

  it.each(VARIABLES_REQUERIDAS.map((n) => [n]))('sin %s: error que nombra la variable', (nombre) => {
    const env: NodeJS.ProcessEnv = { ...COMPLETA }
    delete env[nombre]
    expect(errorDe(env).variables).toEqual([nombre])
  })

  it('una variable con solo espacios cuenta como ausente', () => {
    expect(errorDe({ ...COMPLETA, MERCADOPAGO_PUBLIC_KEY: '   ' }).variables).toEqual(['MERCADOPAGO_PUBLIC_KEY'])
  })

  it('una credencial con espacios internos es inválida', () => {
    expect(errorDe({ ...COMPLETA, MERCADOPAGO_ACCESS_TOKEN: 'APP_USR mal pegado' }).variables).toEqual([
      'MERCADOPAGO_ACCESS_TOKEN',
    ])
  })

  it('lista todas las que faltan, solo con nombres', () => {
    const e = errorDe({ MERCADOPAGO_ACTIVA: 'true' })
    expect([...e.variables].sort()).toEqual([...VARIABLES_REQUERIDAS].sort())
    for (const n of VARIABLES_REQUERIDAS) expect(e.message).toContain(n)
  })

  it('el mensaje de error nunca contiene valores (ni el access token ni el secreto)', () => {
    const e = errorDe({ ...COMPLETA, MERCADOPAGO_PUBLIC_KEY: 'llave con-espacio-xyz' })
    const todo = `${e.message} ${JSON.stringify(e.variables)}`
    expect(todo).not.toContain(TOKEN)
    expect(todo).not.toContain(SECRETO)
    expect(todo).not.toContain('con-espacio-xyz')
  })
})
