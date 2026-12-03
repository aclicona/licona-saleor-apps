/**
 * Estado de un pago de Mercado Pago → evento de transacción de Saleor (B-430 parte 2, B-2819).
 *
 * Función pura. La consumen las partes 3-5 (process, notificaciones, conciliación). Fuentes y fecha de consulta de
 * cada estado en `docs/mercadopago-estados.md`.
 *
 * Solo produce tipos de evento que ya usa `apps/wompi` (`CHARGE_SUCCESS`, `CHARGE_FAILURE`,
 * `CHARGE_ACTION_REQUIRED`, `REFUND_SUCCESS`). Lo que no tiene traducción segura no se inventa:
 *
 * - `rejected` → `CHARGE_ACTION_REQUIRED`, no `CHARGE_FAILURE` (ruling de Fable, B-430): en Checkout Pro el comprador
 *   puede reintentar con otro medio sobre la MISMA preferencia, y `CHARGE_FAILURE` es final en Saleor (tras él ya no
 *   vuelve a llamar a `transactionProcess`; ver `apps/wompi/docs/wompi-estados.md`, B-1057). La transacción la
 *   cierran el pago aprobado posterior o la conciliación al expirar la preferencia (partes 3 y 5).
 * - `authorized` → `CHARGE_ACTION_REQUIRED`: autorizado sin capturar no es dinero cobrado y esta App solo cobra.
 * - `cancelled` → `CHARGE_FAILURE`: el pago no se completó (cancelado o vencido) y no movió dinero.
 * - `refunded` → `REFUND_SUCCESS`: reembolso total hecho en Mercado Pago.
 * - `in_mediation` y `charged_back` → revisión humana: disputa o contracargo sobre un cobro. Saleor no tiene en lo que
 *   usa wompi un evento que lo represente sin riesgo (marcar fallo «des-pagaría» un pedido en disputa que puede
 *   ganarse; ignorarlo esconde un contracargo). Lo decide una persona.
 * - Cualquier otro valor → desconocido. Nunca se adivina por prefijo ni por mayúsculas.
 */

export type EventoSaleor = 'CHARGE_SUCCESS' | 'CHARGE_FAILURE' | 'CHARGE_ACTION_REQUIRED' | 'REFUND_SUCCESS'

/** Estados de pago documentados por Mercado Pago (`status` de `/v1/payments`). */
export const ESTADOS_PAGO = [
  'pending',
  'approved',
  'authorized',
  'in_process',
  'in_mediation',
  'rejected',
  'cancelled',
  'refunded',
  'charged_back',
] as const

export type EstadoPago = (typeof ESTADOS_PAGO)[number]

export type ResultadoEstado =
  | { tipo: 'evento'; evento: EventoSaleor; estado: EstadoPago }
  | { tipo: 'revision-humana'; estado: EstadoPago }
  | { tipo: 'desconocido'; estado: unknown }

const DECISION: ReadonlyMap<string, EventoSaleor | 'revision-humana'> = new Map<EstadoPago, EventoSaleor | 'revision-humana'>([
  ['approved', 'CHARGE_SUCCESS'],
  ['pending', 'CHARGE_ACTION_REQUIRED'],
  ['in_process', 'CHARGE_ACTION_REQUIRED'],
  ['authorized', 'CHARGE_ACTION_REQUIRED'],
  ['rejected', 'CHARGE_ACTION_REQUIRED'],
  ['cancelled', 'CHARGE_FAILURE'],
  ['refunded', 'REFUND_SUCCESS'],
  ['in_mediation', 'revision-humana'],
  ['charged_back', 'revision-humana'],
])

/** Estado apto para el log: uno documentado o `desconocido` (nunca texto libre de un tercero; parte 5, B-2822). */
export function estadoParaLog(estado: unknown): EstadoPago | 'desconocido' {
  return typeof estado === 'string' && DECISION.has(estado) ? (estado as EstadoPago) : 'desconocido'
}

export function resultadoParaEstado(estado: unknown): ResultadoEstado {
  // `Map` y no un objeto literal: `'constructor'` o `'__proto__'` no pueden resolver contra el prototipo.
  const decision = typeof estado === 'string' ? DECISION.get(estado) : undefined
  if (decision === undefined) return { tipo: 'desconocido', estado }
  const conocido = estado as EstadoPago
  if (decision === 'revision-humana') return { tipo: 'revision-humana', estado: conocido }
  return { tipo: 'evento', evento: decision, estado: conocido }
}
