import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Candado de B-430: la red hacia Mercado Pago vive en UN solo módulo, y ningún handler lo usa todavía.
 *
 * Parte 1: ningún fuente de producción de `src/` (no los tests) podía llamar a `fetch(` ni mencionar el host de la
 * API de Mercado Pago. Parte 2 (B-2819): se acota, en el mismo commit que añade el cliente, a una lista cerrada de
 * excepciones (`PERMITIDOS`): solo `mercadopago/cliente.ts`. Y como el cliente ya existe, «apagada» se garantiza con
 * un segundo candado sobre quién importa el cliente. Parte 3 (B-2820): fuera de `src/mercadopago/` solo lo importa
 * `webhooks/sincronos.ts` (`IMPORTADORES_DEL_CLIENTE`), que lo construye únicamente con `MERCADOPAGO_ACTIVA=true`;
 * los handlers y la guardia dependen de `mercadopago/tipos.ts`.
 */

const PROHIBIDO: Array<[RegExp, string]> = [
  [/\bfetch\s*\(/, 'fetch('],
  [/api\.mercadopago\.com/i, 'api.mercadopago.com'],
]

/** Únicos fuentes (relativos a `src/`) que pueden hacer red hacia Mercado Pago. */
const PERMITIDOS = new Set(['mercadopago/cliente.ts'])

/** Únicos fuentes fuera de `src/mercadopago/` que pueden importar el cliente (parte 3). */
const IMPORTADORES_DEL_CLIENTE = ['webhooks/sincronos.ts']

const IMPORTA_CLIENTE = /from\s+['"][^'"]*mercadopago\/cliente(\.js)?['"]|import\(\s*['"][^'"]*mercadopago\/cliente/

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

const raiz = dirname(fileURLToPath(import.meta.url))
const rel = (f: string) => relative(raiz, f).split(sep).join('/')

describe('candado: sin red hacia Mercado Pago fuera del cliente (B-430 partes 1 a 3)', () => {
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

  it('ningún fuente de producción fuera de PERMITIDOS llama a fetch( ni menciona api.mercadopago.com', () => {
    const archivos = fuentesDeProduccion(raiz)
    expect(archivos.length).toBeGreaterThan(5)
    const encontrados = archivos
      .filter((f) => !PERMITIDOS.has(rel(f)))
      .flatMap((f) => hallazgos(readFileSync(f, 'utf8')).map((p) => `${rel(f)} -> ${p}`))
    expect(encontrados).toEqual([])
  })

  it('cada excepción de PERMITIDOS existe (la lista no se pudre)', () => {
    const archivos = new Set(fuentesDeProduccion(raiz).map(rel))
    for (const permitido of PERMITIDOS) expect(archivos.has(permitido)).toBe(true)
  })

  it.each([
    ["import { MercadoPagoClient } from '../mercadopago/cliente.js'", true],
    ['import { MercadoPagoClient } from "./mercadopago/cliente"', true],
    ["const m = await import('../mercadopago/cliente.js')", true],
    ["import { resultadoParaEstado } from '../mercadopago/estados.js'", false],
  ])('detecta importación del cliente: %s', (codigo, esperado) => {
    expect(IMPORTA_CLIENTE.test(codigo)).toBe(esperado)
  })

  it('fuera de src/mercadopago/ solo sincronos.ts importa el cliente (parte 3)', () => {
    const importadores = fuentesDeProduccion(raiz)
      .filter((f) => !rel(f).startsWith('mercadopago/'))
      .filter((f) => IMPORTA_CLIENTE.test(readFileSync(f, 'utf8')))
      .map(rel)
    expect(importadores).toEqual(IMPORTADORES_DEL_CLIENTE)
  })

  it('sincronos.ts solo construye el cliente con la App encendida', () => {
    const fuente = readFileSync(join(raiz, 'webhooks/sincronos.ts'), 'utf8')
    expect(fuente.match(/new MercadoPagoClient\(/g)).toHaveLength(1)
    expect(fuente).toMatch(/config\.activa\s*\?\s*\{\s*mercadopago: new MercadoPagoClient\(/)
  })
})
