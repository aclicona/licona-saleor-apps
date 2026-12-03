import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Candado de la parte 1 de B-430: la App NO puede hablar con Mercado Pago.
 *
 * Falla si algún fuente de producción de `src/` (no los tests) llama a `fetch(` o menciona el host de
 * la API de Mercado Pago. Es la garantía mecánica de que «apagada» no depende de un `if`: no existe el
 * código que cobra. La parte 3 (cliente HTTP con `fetch`, sin SDK) quitará o acotará este candado a
 * propósito, en el mismo commit que añade el cliente.
 */

const PROHIBIDO: Array<[RegExp, string]> = [
  [/\bfetch\s*\(/, 'fetch('],
  [/api\.mercadopago\.com/i, 'api.mercadopago.com'],
]

function fuentesDeProduccion(dir: string): string[] {
  return readdirSync(dir).flatMap((nombre) => {
    const ruta = join(dir, nombre)
    if (statSync(ruta).isDirectory()) return fuentesDeProduccion(ruta)
    return ruta.endsWith('.ts') && !ruta.endsWith('.test.ts') ? [ruta] : []
  })
}

export function hallazgos(codigo: string): string[] {
  return PROHIBIDO.filter(([re]) => re.test(codigo)).map(([, nombre]) => nombre)
}

describe('candado: sin red hacia Mercado Pago (B-430 parte 1)', () => {
  it.each([
    ["await fetch('https://x')", 'fetch('],
    ['const r = await fetch (url, init)', 'fetch('],
    ["const URL = 'https://api.mercadopago.com/v1/payments'", 'api.mercadopago.com'],
  ])('detecta: %s', (codigo, patron) => {
    expect(hallazgos(codigo)).toContain(patron)
  })

  it.each(['fetchFn?: typeof fetch', 'refetch()', "const sitio = 'https://www.mercadopago.com.co'"])('no marca: %s', (codigo) => {
    expect(hallazgos(codigo)).toEqual([])
  })

  it('ningún fuente de producción llama a fetch( ni menciona api.mercadopago.com', () => {
    const raiz = dirname(fileURLToPath(import.meta.url))
    const archivos = fuentesDeProduccion(raiz)
    expect(archivos.length).toBeGreaterThan(5)
    const encontrados = archivos.flatMap((f) => hallazgos(readFileSync(f, 'utf8')).map((p) => `${relative(raiz, f)} -> ${p}`))
    expect(encontrados).toEqual([])
  })
})
