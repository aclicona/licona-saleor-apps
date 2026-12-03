/**
 * Qué pagos de Mercado Pago se reembolsan por API (B-430 parte 5, B-2822; patrón de B-2686 en `apps/wompi`).
 *
 * Función pura sobre `payment_type_id` de `GET /v1/payments/{id}`, dato externo sin validar. Valores documentados
 * (REF`get-payment/get.md`, 2026-12-03): `ticket` (efectivo), `bank_transfer` (PSE), `credit_card`, `debit_card`,
 * `prepaid_card`, `digital_wallet`, `crypto_transfer`; `atm` y `account_money` aparecen en otras páginas.
 *
 * **[NV]** La documentación oficial NO lista medios sin reembolso por API: la guía de Checkout Pro solo dice que la
 * tarjeta de crédito se devuelve al extracto y «los demás medios, a la cuenta del pagador». Un pago en efectivo o por
 * PSE no tiene por qué tener cuenta de Mercado Pago detrás, y el plan de B-430 los trata como no reembolsables por
 * API (como wompi). Se declara `no_reembolsable` solo con evidencia POSITIVA (`ticket`, `bank_transfer`, `atm`); ante
 * la duda (campo ausente, valor nuevo) es `desconocido` y el reembolso se intenta: Mercado Pago lo rechazaría con un
 * 4xx. Lo confirmará la cuenta de pruebas (B-2824). Ver `docs/mercadopago-estados.md` § Reembolsos.
 */

export interface MedioConsultado {
  veredicto: 'no_reembolsable' | 'reembolsable' | 'desconocido'
  /** `payment_type_id` si es uno conocido (nunca texto libre del tercero). */
  medio?: string
}

/** Medios sin reembolso por API y su nombre para el operador. */
const NO_REEMBOLSABLES: ReadonlyMap<string, string> = new Map([
  ['ticket', 'efectivo'],
  ['bank_transfer', 'PSE (transferencia bancaria)'],
  ['atm', 'pago en cajero'],
])

/** Medios que Mercado Pago reembolsa por API (al extracto o a la cuenta del pagador). */
const REEMBOLSABLES: ReadonlySet<string> = new Set(['credit_card', 'debit_card', 'prepaid_card', 'account_money', 'digital_wallet'])

export function clasificarMedio(pago: { payment_type_id?: unknown }): MedioConsultado {
  const tipo = pago.payment_type_id
  if (typeof tipo !== 'string') return { veredicto: 'desconocido' }
  if (NO_REEMBOLSABLES.has(tipo)) return { veredicto: 'no_reembolsable', medio: tipo }
  if (REEMBOLSABLES.has(tipo)) return { veredicto: 'reembolsable', medio: tipo }
  return { veredicto: 'desconocido' }
}

/** Mensaje al operador para un pago `no_reembolsable` (fijo salvo el nombre del medio, que sale de la tabla). */
export function mensajeMedioNoReembolsable({ medio = '' }: Pick<MedioConsultado, 'medio'>): string {
  const nombre = NO_REEMBOLSABLES.get(medio) ?? 'este medio'
  return `Mercado Pago no reembolsa por API los pagos en ${nombre}. No se pidió nada a Mercado Pago ni se movió dinero. Devuelve el dinero al comprador por transferencia y regístralo en el pedido como devolución manual.`
}
