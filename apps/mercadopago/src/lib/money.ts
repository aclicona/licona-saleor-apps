/**
 * Importes para Mercado Pago (B-430).
 *
 * Mercado Pago Colombia cobra en pesos (COP) y su `unit_price`/`transaction_amount` es un número en la
 * moneda, no en centavos (a diferencia de Wompi). Esta App solo acepta COP en pesos ENTEROS: el peso
 * colombiano no usa decimales en la práctica, y un importe con decimales o en otra moneda es un dato que
 * no entendemos — se LANZA en vez de redondear o convertir, para no cobrar algo distinto en silencio.
 *
 * Ruido decimal (decisión de la parte 3, B-2820): Saleor guarda importes con 3 decimales
 * (`DEFAULT_DECIMAL_PLACES = 3`) y puede entregar residuo de punto flotante (`120000.004`, ver
 * `apps/wompi/src/lib/money.ts`). Dos funciones, con papeles distintos:
 * - `pesosCop` (estricta): la usa el cliente justo antes de enviar. Solo pasa un entero exacto.
 * - `pesosCopDesdeSaleor` (entrada): la usan los handlers con `action.amount`. Redondea al peso SOLO si el
 *   residuo es menor que medio centavo (`TOLERANCIA_RUIDO_COP`): eso es ruido de almacenamiento, no dinero. Un
 *   residuo mayor (`120000.5`, `19.99`) es un importe con decimales de verdad y se LANZA: cobrar
 *   el redondeo sería cobrar algo distinto de lo que dice el pedido.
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

/**
 * Por debajo de medio centavo, la fracción es ruido del almacenamiento de 3 decimales de Saleor (`.001`–`.004`).
 * Medio y no uno entero: en IEEE-754 `120000.01 - 120000` da `0.0099999…`, y un umbral de un centavo dejaría
 * pasar un centavo real.
 */
export const TOLERANCIA_RUIDO_COP = 0.005

/**
 * `action.amount` de Saleor → pesos COP enteros, absorbiendo solo el ruido de punto flotante.
 * @throws ImporteInvalido si la moneda no es COP, si no es un número finito, si trae decimales reales
 *   (residuo ≥ `TOLERANCIA_RUIDO_COP`) o si no queda un importe positivo.
 */
export function pesosCopDesdeSaleor(importe: unknown, moneda: unknown): number {
  if (moneda !== MONEDA_COP) throw new ImporteInvalido(`Moneda no soportada: solo ${MONEDA_COP}`)
  if (typeof importe !== 'number' || !Number.isFinite(importe)) {
    throw new ImporteInvalido('Importe inválido: no es un número finito')
  }
  const redondeado = Math.round(importe)
  if (Math.abs(importe - redondeado) >= TOLERANCIA_RUIDO_COP) {
    throw new ImporteInvalido('Importe inválido: COP sin decimales')
  }
  return pesosCop(redondeado, moneda)
}
