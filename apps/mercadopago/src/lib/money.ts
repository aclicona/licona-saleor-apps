/**
 * Importes para Mercado Pago (B-430).
 *
 * Mercado Pago Colombia cobra en pesos (COP) y su `unit_price`/`transaction_amount` es un número en la
 * moneda, no en centavos (a diferencia de Wompi). Esta App solo acepta COP en pesos ENTEROS: el peso
 * colombiano no usa decimales en la práctica, y un importe con decimales o en otra moneda es un dato que
 * no entendemos — se LANZA en vez de redondear o convertir, para no cobrar algo distinto en silencio.
 *
 * Nota: Saleor guarda importes con 3 decimales y puede entregar residuo de punto flotante
 * (`120000.004`, ver `apps/wompi/src/lib/money.ts`). Aquí eso también se rechaza a propósito: en la
 * parte 1 nada cobra, y la parte 3 decidirá con evidencia del fork si hace falta tolerarlo.
 */

/** Única moneda aceptada. */
export const MONEDA_COP = 'COP'

export class ImporteInvalido extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImporteInvalido'
  }
}

/**
 * Valida un importe de Saleor y lo devuelve como pesos COP enteros.
 * @throws ImporteInvalido si la moneda no es COP o el importe no es un entero finito positivo.
 */
export function pesosCop(importe: unknown, moneda: unknown): number {
  if (moneda !== MONEDA_COP) throw new ImporteInvalido(`Moneda no soportada: solo ${MONEDA_COP}`)
  if (typeof importe !== 'number' || !Number.isFinite(importe)) {
    throw new ImporteInvalido('Importe inválido: no es un número finito')
  }
  if (!Number.isInteger(importe)) throw new ImporteInvalido('Importe inválido: COP sin decimales')
  if (importe <= 0) throw new ImporteInvalido('Importe inválido: debe ser positivo')
  return importe
}
