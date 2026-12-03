import { describe, expect, it, vi } from 'vitest'
import { ErrorSiigo } from '../providers/siigo/cliente.js'
import { CATALOGOS, listarCatalogos } from './catalogos-siigo.js'

type Respuestas = Record<string, unknown | Error | ((params?: Record<string, string | number>) => unknown)>

function siigoDoble(respuestas: Respuestas) {
  const consultar = vi.fn(async (ruta: string, params?: Record<string, string | number>) => {
    await Promise.resolve()
    const r = respuestas[ruta]
    if (r instanceof Error) throw r
    if (typeof r === 'function') return r(params)
    return r
  })
  return { consultar }
}

describe('catálogos de Siigo', () => {
  it('consulta los cinco catálogos con los filtros de la factura de venta', () => {
    expect(CATALOGOS.map((c) => [c.ruta, c.params])).toEqual([
      ['/v1/document-types', { type: 'FV' }],
      ['/v1/users', undefined],
      ['/v1/payment-types', { document_type: 'FV' }],
      ['/v1/taxes', undefined],
      ['/v1/products', undefined],
    ])
  })

  it('imprime solo los campos permitidos y la variable de entorno a la que corresponden', async () => {
    const siigo = siigoDoble({
      '/v1/document-types': [{ id: 24446, code: '1', name: 'Factura electrónica', consecutive: 10, cost_center: true }],
      '/v1/users': { pagination: { page: 1, page_size: 25, total_results: 1 }, results: [{ id: 629, first_name: 'Ana', last_name: 'Pérez', email: 'ana@tienda.co', identification: '123' }] },
      '/v1/payment-types': [{ id: 5636, name: 'Tarjeta', type: 'Tarjeta', active: true }],
      '/v1/taxes': [{ id: 13156, name: 'IVA 19%', type: 'IVA', percentage: 19, active: true }],
      '/v1/products': { pagination: { page: 1, page_size: 100, total_results: 1 }, results: [{ id: 'uuid-p', code: 'ENVIO', name: 'Envío', active: true, prices: [] }] },
    })
    const texto = (await listarCatalogos(siigo)).join('\n')
    expect(texto).toContain('SIIGO_DOCUMENTO_ID')
    expect(texto).toContain('id=24446 code=1 name=Factura electrónica')
    expect(texto).toContain('SIIGO_VENDEDOR_ID')
    expect(texto).toContain('id=629 first_name=Ana last_name=Pérez')
    expect(texto).toContain('id=13156 name=IVA 19% type=IVA percentage=19 active=true')
    expect(texto).toContain('code=ENVIO name=Envío')
    expect(texto).not.toContain('ana@tienda.co')
    expect(texto).not.toContain('identification')
    expect(texto).not.toContain('consecutive')
  })

  it('pagina los catálogos con paginación', async () => {
    const pagina = (params?: Record<string, string | number>) =>
      params?.page === 2
        ? { pagination: { page: 2, page_size: 100, total_results: 101 }, results: [{ code: 'P-101', name: 'Último' }] }
        : { pagination: { page: 1, page_size: 100, total_results: 101 }, results: Array.from({ length: 100 }, (_, i) => ({ code: `P-${i}`, name: 'x' })) }
    const siigo = siigoDoble({ '/v1/document-types': [], '/v1/users': [], '/v1/payment-types': [], '/v1/taxes': [], '/v1/products': pagina })
    const texto = (await listarCatalogos(siigo)).join('\n')
    expect(texto).toContain('code=P-101')
    expect(siigo.consultar).toHaveBeenCalledWith('/v1/products', { page: 1, page_size: 100 })
    expect(siigo.consultar).toHaveBeenCalledWith('/v1/products', { page: 2, page_size: 100 })
    expect(siigo.consultar).toHaveBeenCalledWith('/v1/users', { page: 1, page_size: 100 })
  })

  it('un catálogo que falla se informa sin cortar los demás ni mostrar credenciales', async () => {
    const siigo = siigoDoble({
      '/v1/document-types': new ErrorSiigo('ambiguo', 'consulta', 'error HTTP', 500),
      '/v1/users': [],
      '/v1/payment-types': [],
      '/v1/taxes': [{ id: 1, name: 'IVA' }],
      '/v1/products': [],
    })
    const texto = (await listarCatalogos(siigo)).join('\n')
    expect(texto).toContain('no se pudo consultar')
    expect(texto).toContain('HTTP 500')
    expect(texto).toContain('id=1 name=IVA')
  })

  it('forma desconocida → se informa, no se inventa', async () => {
    const siigo = siigoDoble({ '/v1/document-types': { raro: 1 }, '/v1/users': [], '/v1/payment-types': [], '/v1/taxes': [], '/v1/products': [] })
    expect((await listarCatalogos(siigo)).join('\n')).toContain('respuesta con forma desconocida')
  })
})
