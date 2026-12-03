import { describe, expect, it } from 'vitest'
import {
  ErrorDeConfiguracion,
  SIIGO_API_URL_POR_DEFECTO,
  VARIABLES_REQUERIDAS,
  cargarConfig,
  credencialesSiigoDesdeEntorno,
} from './config.js'

const SECRETO = 'access-key-que-no-debe-aparecer'
const TOKEN_APP = 'token-de-la-app-que-no-debe-aparecer'

const COMPLETA = {
  FACTURACION_ACTIVA: 'true',
  SIIGO_USERNAME: 'api@tienda.co',
  SIIGO_ACCESS_KEY: SECRETO,
  SIIGO_PARTNER_ID: 'LiconaStore',
  SIIGO_DOCUMENTO_ID: '24446',
  SIIGO_VENDEDOR_ID: '629',
  SIIGO_FORMA_PAGO_ID: '5636',
  SIIGO_IMPUESTO_IVA_ID: '13156',
  SIIGO_CODIGO_ENVIO: 'ENVIO',
  SIIGO_PRECIOS_INCLUYEN_IVA: 'true',
  SALEOR_API_URL: 'https://saleor.example.com/graphql/',
  SALEOR_APP_TOKEN: TOKEN_APP,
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

describe('interruptor FACTURACION_ACTIVA', () => {
  it('ausente: apagada y arranca aunque no haya ninguna variable de Siigo', () => {
    expect(cargarConfig({})).toEqual({ activa: false })
  })

  it('"false" o vacío: apagada sin aviso', () => {
    expect(cargarConfig({ FACTURACION_ACTIVA: 'false' })).toEqual({ activa: false })
    expect(cargarConfig({ FACTURACION_ACTIVA: '' })).toEqual({ activa: false })
  })

  it.each(['TRUE', 'True', '1', 'si', 'yes', ' true', 'true '])(
    '"%s" no es el literal true: apagada, con aviso, aunque la config esté completa',
    (v) => {
      const config = cargarConfig({ ...COMPLETA, FACTURACION_ACTIVA: v })
      expect(config.activa).toBe(false)
      expect(config).toHaveProperty('aviso')
    },
  )

  it('el aviso no repite el valor recibido', () => {
    const config = cargarConfig({ FACTURACION_ACTIVA: 'valor-raro-123' })
    expect(JSON.stringify(config)).not.toContain('valor-raro-123')
  })
})

describe('facturación activa', () => {
  it('con todo presente devuelve la config tipada y el default de la URL', () => {
    const config = cargarConfig(COMPLETA)
    expect(config).toEqual({
      activa: true,
      siigo: {
        username: 'api@tienda.co',
        accessKey: SECRETO,
        partnerId: 'LiconaStore',
        apiUrl: SIIGO_API_URL_POR_DEFECTO,
        documentoId: 24446,
        vendedorId: 629,
        formaPagoId: 5636,
        impuestoIvaId: 13156,
        codigoEnvio: 'ENVIO',
        preciosIncluyenIva: true,
        enviarDian: false,
      },
    })
  })

  it('SIIGO_ENVIAR_DIAN solo se enciende con el literal true', () => {
    const si = cargarConfig({ ...COMPLETA, SIIGO_ENVIAR_DIAN: 'true' })
    const no = cargarConfig({ ...COMPLETA, SIIGO_ENVIAR_DIAN: 'TRUE' })
    expect(si.activa && si.siigo.enviarDian).toBe(true)
    expect(no.activa && no.siigo.enviarDian).toBe(false)
  })

  it('SIIGO_PRECIOS_INCLUYEN_IVA: literal true o false, nada más', () => {
    const no = cargarConfig({ ...COMPLETA, SIIGO_PRECIOS_INCLUYEN_IVA: 'false' })
    expect(no.activa && no.siigo.preciosIncluyenIva).toBe(false)
    expect(errorDe({ ...COMPLETA, SIIGO_PRECIOS_INCLUYEN_IVA: 'TRUE' }).variables).toEqual(['SIIGO_PRECIOS_INCLUYEN_IVA'])
    expect(errorDe({ ...COMPLETA, SIIGO_PRECIOS_INCLUYEN_IVA: 'si' }).variables).toEqual(['SIIGO_PRECIOS_INCLUYEN_IVA'])
  })

  it.each(['SALEOR_API_URL', 'SALEOR_APP_TOKEN'])('activa sin %s: aborta nombrándola, sin citar valores', (nombre) => {
    const env: NodeJS.ProcessEnv = { ...COMPLETA }
    delete env[nombre]
    const e = errorDe(env)
    expect(e.variables).toEqual([nombre])
    expect(e.message).not.toContain(TOKEN_APP)
    expect(e.message).not.toContain(SECRETO)
  })

  it('apagada arranca aunque falten SALEOR_API_URL y SALEOR_APP_TOKEN', () => {
    expect(cargarConfig({ FACTURACION_ACTIVA: 'false' })).toEqual({ activa: false })
  })

  it('respeta SIIGO_API_URL y le quita la barra final', () => {
    const config = cargarConfig({ ...COMPLETA, SIIGO_API_URL: 'https://otra.siigo.test/' })
    expect(config.activa && config.siigo.apiUrl).toBe('https://otra.siigo.test')
  })

  it.each(VARIABLES_REQUERIDAS.map((n) => [n]))('sin %s: error que nombra la variable', (nombre) => {
    const env: NodeJS.ProcessEnv = { ...COMPLETA }
    delete env[nombre]
    expect(errorDe(env).variables).toEqual([nombre])
  })

  it('una variable con solo espacios cuenta como ausente', () => {
    expect(errorDe({ ...COMPLETA, SIIGO_USERNAME: '   ' }).variables).toEqual(['SIIGO_USERNAME'])
  })

  it('lista todas las que faltan, solo con nombres', () => {
    const e = errorDe({ FACTURACION_ACTIVA: 'true' })
    expect([...e.variables].sort()).toEqual([...VARIABLES_REQUERIDAS].sort())
    for (const n of VARIABLES_REQUERIDAS) expect(e.message).toContain(n)
  })

  it.each([
    ['SIIGO_DOCUMENTO_ID', 'abc'],
    ['SIIGO_VENDEDOR_ID', '0'],
    ['SIIGO_FORMA_PAGO_ID', '-5'],
    ['SIIGO_IMPUESTO_IVA_ID', '1.5'],
    ['SIIGO_API_URL', 'http://api.siigo.com'],
    ['SIIGO_API_URL', 'no-es-url'],
  ])('%s=%s inválida: error que la nombra', (nombre, v) => {
    expect(errorDe({ ...COMPLETA, [nombre]: v }).variables).toEqual([nombre])
  })

  it('el mensaje de error nunca contiene valores (ni la access_key)', () => {
    const e = errorDe({ ...COMPLETA, SIIGO_DOCUMENTO_ID: 'id-invalido-xyz' })
    expect(e.message).not.toContain(SECRETO)
    expect(e.message).not.toContain('id-invalido-xyz')
    expect(e.message).not.toContain('api@tienda.co')
  })
})

describe('credencialesSiigoDesdeEntorno (scripts de operación, B-2816)', () => {
  it('lee solo las credenciales, sin exigir FACTURACION_ACTIVA ni el catálogo', () => {
    const c = credencialesSiigoDesdeEntorno({ SIIGO_USERNAME: 'u', SIIGO_ACCESS_KEY: SECRETO, SIIGO_PARTNER_ID: 'p' })
    expect(c).toEqual({ username: 'u', accessKey: SECRETO, partnerId: 'p', apiUrl: SIIGO_API_URL_POR_DEFECTO })
  })

  it('faltantes → ErrorDeConfiguracion con los nombres, nunca los valores', () => {
    let error: unknown
    try {
      credencialesSiigoDesdeEntorno({ SIIGO_ACCESS_KEY: SECRETO, SIIGO_API_URL: 'http://inseguro.test' })
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(ErrorDeConfiguracion)
    const e = error as ErrorDeConfiguracion
    expect([...e.variables].sort()).toEqual(['SIIGO_API_URL', 'SIIGO_PARTNER_ID', 'SIIGO_USERNAME'])
    expect(e.message).not.toContain(SECRETO)
  })
})
