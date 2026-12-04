/**
 * Medio de pago de una transacción de Wompi en el formato que Saleor guarda en la TransactionItem (B-2862), para que
 * el Dashboard muestre p. ej. «Visa crédito ···4242» o «PSE».
 *
 * Dos destinos con el mismo contenido:
 * - `paymentMethodDetails` de las respuestas de TRANSACTION_INITIALIZE_SESSION / TRANSACTION_PROCESS_SESSION
 *   (fork: `saleor/webhook/response_schemas/transaction.py`, `CardPaymentMethodDetails` / `OtherPaymentMethodDetails`).
 * - `paymentMethodDetails: PaymentMethodDetailsInput` de `transactionEventReport` (`{ card }` u `{ other }`).
 *
 * En los dos un dato fuera de esquema TUMBA todo: en la sesión Saleor descarta la respuesta entera y en el reporte
 * la mutación falla con INVALID (un CHARGE_SUCCESS sin registrar). Por eso cada dato externo se valida contra los
 * límites del fork (name ≤ 256, brand ≤ 40, lastDigits ≤ 4, expMonth 1–12, expYear 2000–9999) y lo que no cumple
 * se OMITE. Sin medio reconocible no se devuelve nada: la respuesta queda como antes.
 *
 * El proveedor («Wompi») no viaja: ni la respuesta de sesión ni `transactionEventReport` aceptan el `name` de la
 * transacción (solo `transactionCreate`/`transactionUpdate`). Ver `docs/wompi-estados.md` → «Medio de pago en Saleor».
 */
import { NOMBRES, sanear } from './medio-reembolsable.js'

export type DetalleMedioPago =
  | { type: 'CARD'; name: string; brand?: string; lastDigits?: string; expMonth?: number; expYear?: number }
  | { type: 'OTHER'; name: string }

export type EntradaDetalleMedioPago =
  | { card: Omit<Extract<DetalleMedioPago, { type: 'CARD' }>, 'type'> }
  | { other: { name: string } }

/** Medios sin reembolso por API que no están en `NOMBRES` (el de `medio-reembolsable.ts`). */
const OTROS_NOMBRES = new Map([
  ['DAVIPLATA', 'Daviplata'],
  ['BANCOLOMBIA_COLLECT', 'Corresponsal Bancolombia'],
  ['PCOL', 'Puntos Colombia'],
  ['SU_PLUS', 'SU+ Pay'],
])

const MARCAS = new Map([
  ['VISA', 'Visa'],
  ['MASTERCARD', 'Mastercard'],
  ['AMEX', 'American Express'],
  ['AMERICAN_EXPRESS', 'American Express'],
  ['DINERS', 'Diners Club'],
  ['DINERS_CLUB', 'Diners Club'],
])

const TIPO_TARJETA = new Map([
  ['CREDIT', 'crédito'],
  ['DEBIT', 'débito'],
])

const MAX_MARCA = 40
const ULTIMOS_4 = /^\d{4}$/
const ANIO_MIN = 2000
const ANIO_MAX = 9999

const comoObjeto = (valor: unknown): Record<string, unknown> | undefined =>
  typeof valor === 'object' && valor !== null && !Array.isArray(valor) ? (valor as Record<string, unknown>) : undefined

/** Entero desde un número entero o un texto de solo dígitos (Wompi manda `"06"`, `"29"`). */
function entero(valor: unknown): number | undefined {
  if (typeof valor === 'number') return Number.isInteger(valor) ? valor : undefined
  return typeof valor === 'string' && /^\d{1,4}$/.test(valor) ? Number(valor) : undefined
}

function mes(valor: unknown): number | undefined {
  const m = entero(valor)
  return m !== undefined && m >= 1 && m <= 12 ? m : undefined
}

/** Wompi da el año con 2 dígitos (`"29"` = 2029); se acepta también con 4. */
function anio(valor: unknown): number | undefined {
  const a = entero(valor)
  if (a === undefined) return undefined
  const completo = typeof valor === 'string' && valor.length === 2 ? ANIO_MIN + a : a
  return completo >= ANIO_MIN && completo <= ANIO_MAX ? completo : undefined
}

/** `VISA` → `Visa`; una marca no listada se muestra con cada palabra capitalizada. */
function marca(valor: unknown): string | undefined {
  const s = sanear(valor)
  if (!s) return undefined
  const legible =
    MARCAS.get(s) ??
    s
      .split('_')
      .filter(Boolean)
      .map((p) => p[0] + p.slice(1).toLowerCase())
      .join(' ')
  return legible.slice(0, MAX_MARCA) || undefined
}

function detalleTarjeta(extra: Record<string, unknown> | undefined): DetalleMedioPago {
  const brand = marca(extra?.brand)
  const tipo = TIPO_TARJETA.get(sanear(extra?.card_type) ?? '')
  const lastDigits = typeof extra?.last_four === 'string' && ULTIMOS_4.test(extra.last_four) ? extra.last_four : undefined
  const expMonth = mes(extra?.exp_month)
  const expYear = anio(extra?.exp_year)
  return {
    type: 'CARD',
    name: [brand ?? 'Tarjeta', tipo].filter(Boolean).join(' '),
    ...(brand ? { brand } : {}),
    ...(lastDigits ? { lastDigits } : {}),
    ...(expMonth ? { expMonth } : {}),
    ...(expYear ? { expYear } : {}),
  }
}

/** Detalle del medio de una transacción de Wompi (dato externo sin validar). `undefined` si no se reconoce. */
export function detalleMedioPago(transaccion: unknown): DetalleMedioPago | undefined {
  const txn = comoObjeto(transaccion)
  const metodo = comoObjeto(txn?.payment_method)
  const medio = sanear(txn?.payment_method_type) ?? sanear(metodo?.type)
  if (!medio) return undefined
  if (medio === 'CARD') return detalleTarjeta(comoObjeto(metodo?.extra))
  return { type: 'OTHER', name: NOMBRES.get(medio) ?? OTROS_NOMBRES.get(medio) ?? medio }
}

/** Variable `paymentMethodDetails` de `transactionEventReport`; `undefined` no viaja y Saleor no toca el medio. */
export function entradaDetalleMedioPago(detalle: DetalleMedioPago | undefined): EntradaDetalleMedioPago | undefined {
  if (!detalle) return undefined
  if (detalle.type === 'OTHER') return { other: { name: detalle.name } }
  const { type: _tipo, ...card } = detalle
  return { card }
}

/** Fragmento para esparcir en una respuesta de sesión: `{ paymentMethodDetails }` o `{}`. */
export function conDetalleMedioPago(transaccion: unknown): { paymentMethodDetails?: DetalleMedioPago } {
  const detalle = detalleMedioPago(transaccion)
  return detalle ? { paymentMethodDetails: detalle } : {}
}

/** Forma de un valor crudo del vencimiento, sin el valor: `ausente`, `numero`, `texto:<n>`, `texto-no-numerico:<n>`, `otro`. */
export type FormaValor = 'ausente' | 'numero' | `texto:${number}` | `texto-no-numerico:${number}` | 'otro'

export type DiagnosticoVencimiento = { clavesExtra: string[]; expMonth: FormaValor; expYear: FormaValor }

const CLAVE_SEGURA = /^[A-Za-z0-9_]{1,40}$/
const MAX_CLAVES = 30

function forma(valor: unknown): FormaValor {
  if (valor === undefined) return 'ausente'
  if (typeof valor === 'number') return 'numero'
  if (typeof valor === 'string') return /^\d+$/.test(valor) ? `texto:${valor.length}` : `texto-no-numerico:${valor.length}`
  return 'otro'
}

/**
 * B-2874: una compra real con tarjeta quedó en Saleor sin `expMonth`/`expYear`, y no hay respuestas reales de Wompi
 * para saber si `payment_method.extra` trae el vencimiento, con otro nombre o en otro formato. Devuelve, SOLO cuando
 * el medio es tarjeta y al detalle le falta el mes o el año, los NOMBRES de las claves de `extra` (filtrados y
 * acotados) y la FORMA de los valores crudos del vencimiento. Nunca devuelve un valor: es apto para el log.
 */
export function diagnosticoVencimiento(transaccion: unknown): DiagnosticoVencimiento | undefined {
  const detalle = detalleMedioPago(transaccion)
  if (detalle?.type !== 'CARD' || (detalle.expMonth !== undefined && detalle.expYear !== undefined)) return undefined
  const extra = comoObjeto(comoObjeto(comoObjeto(transaccion)?.payment_method)?.extra)
  const clavesExtra = Object.keys(extra ?? {})
    .filter((clave) => CLAVE_SEGURA.test(clave))
    .sort()
    .slice(0, MAX_CLAVES)
  return { clavesExtra, expMonth: forma(extra?.exp_month), expYear: forma(extra?.exp_year) }
}
