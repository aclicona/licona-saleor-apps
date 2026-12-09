/**
 * Qué pagos admiten reembolso por API (B-2686). Wompi confirmó por soporte (caso 702256, 2026-11-27) que
 * `POST /v1/refunds` solo aplica a tarjeta de CRÉDITO; el resto se devuelve por fuera.
 *
 * Funciones puras sobre `GET /v1/transactions/{id}`, dato externo sin validar. Solo se declara
 * `no_reembolsable` con evidencia POSITIVA: ante la duda (campo ausente, forma rara) es `desconocido` y el
 * reembolso se intenta como siempre. Ver «Medios no reembolsables» en `docs/wompi-estados.md`.
 */

export interface MedioConsultado {
  veredicto: 'no_reembolsable' | 'credito' | 'desconocido'
  /** `payment_method_type` saneado, si venía. */
  medio?: string
  /** `payment_method.extra.card_type` saneado, si venía. */
  tipoTarjeta?: string
  /** `payment_method.extra.brand` saneado, si venía (solo para el mensaje al operador). */
  marca?: string
  /** `disbursement` no nulo = Wompi ya liquidó el pago. No bloquea el reembolso; sí cambia el mensaje de un rechazo. */
  desembolsada: boolean
}

const MAX_VALOR = 30

/** Nombre legible de los medios conocidos; cualquier otro se muestra con su valor saneado. */
export const NOMBRES = new Map([
  ['PSE', 'PSE'],
  ['NEQUI', 'Nequi'],
  ['BANCOLOMBIA_TRANSFER', 'Botón Bancolombia'],
  ['BANCOLOMBIA_QR', 'QR Bancolombia'],
])
const TARJETA_DEBITO = 'tarjeta débito'

/** Texto externo reducido a [A-Z0-9_] y 30 caracteres; `undefined` si no es texto o queda vacío. */
export function sanear(valor: unknown): string | undefined {
  if (typeof valor !== 'string') return undefined
  return valor.toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, MAX_VALOR) || undefined
}

const comoObjeto = (valor: unknown): Record<string, unknown> | undefined =>
  typeof valor === 'object' && valor !== null ? (valor as Record<string, unknown>) : undefined

/** Clasifica la transacción consultada. `idEsperado` es el `pspReference`: otra transacción no es evidencia. */
export function clasificarMedio(transaccion: unknown, idEsperado: string): MedioConsultado {
  const txn = comoObjeto(transaccion)
  if (!txn || txn.id !== idEsperado) return { veredicto: 'desconocido', desembolsada: false }

  const medio = sanear(txn.payment_method_type)
  const tipoTarjeta = sanear(comoObjeto(comoObjeto(txn.payment_method)?.extra)?.card_type)
  const marca = sanear(comoObjeto(comoObjeto(txn.payment_method)?.extra)?.brand)
  const base = { medio, tipoTarjeta, marca, desembolsada: txn.disbursement != null }

  if (medio === undefined) return { ...base, veredicto: 'desconocido' }
  if (medio !== 'CARD' || tipoTarjeta === 'DEBIT') return { ...base, veredicto: 'no_reembolsable' }
  return { ...base, veredicto: tipoTarjeta === 'CREDIT' ? 'credito' : 'desconocido' }
}

/** Mensaje al operador para un pago clasificado como `no_reembolsable`. */
export function mensajeMedioNoReembolsable({ medio = '' }: Pick<MedioConsultado, 'medio'>): string {
  // `CARD` solo llega aquí cuando es débito.
  const nombre = medio === 'CARD' ? TARJETA_DEBITO : (NOMBRES.get(medio) ?? medio)
  return `Wompi no reembolsa por API los pagos con ${nombre}: solo los de tarjeta de crédito. No se pidió nada a Wompi ni se movió dinero. Devuelve el dinero al comprador por transferencia y regístralo en el pedido como devolución manual.`
}

/** `MASTERCARD` -> `Mastercard`, `AMERICAN_EXPRESS` -> `American Express`. */
const marcaLegible = (marca: string) =>
  marca
    .split('_')
    .filter(Boolean)
    .map((p) => p[0] + p.slice(1).toLowerCase())
    .join(' ')

/**
 * Medio del pago para el mensaje de un rechazo de reembolso: «tarjeta de crédito Mastercard», «tarjeta Visa»,
 * «tarjeta». `undefined` si el medio es desconocido: no se inventa. La marca solo se añade si la respuesta la traía.
 */
export function descripcionMedio({ veredicto, medio, marca }: Pick<MedioConsultado, 'veredicto' | 'medio' | 'marca'>): string | undefined {
  if (veredicto !== 'credito' && medio !== 'CARD') return undefined
  const base = veredicto === 'credito' ? 'tarjeta de crédito' : 'tarjeta'
  return marca ? `${base} ${marcaLegible(marca)}` : base
}
