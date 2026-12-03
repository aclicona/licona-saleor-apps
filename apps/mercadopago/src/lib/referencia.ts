/**
 * La `external_reference` que viaja a Mercado Pago y vuelve (B-430 parte 3, B-2820).
 *
 * Mismo invariante que `apps/wompi/src/lib/referencia.ts`: **la referencia que se manda a la pasarela TIENE que
 * poder volver a ser el ID de transacción de Saleor**, porque con ella se buscan los pagos (`transaction-process`,
 * la guardia de segundo cobro) y con ella reportará la parte 4 (`transactionEventReport`). Un módulo con su
 * inversa y un test de ida y vuelta, no una asignación suelta.
 *
 * Diferencia con wompi, medida: el ID global de una transacción es `base64("TransactionItem:<uuid>")`,
 * **72 caracteres** terminados en `==`; en base64url sin relleno son 70, y codificado otra vez (como hace wompi con
 * `WOMPI_REFERENCIA_CODIFICADA`) 96. Mercado Pago admite **como máximo 64 caracteres `[A-Za-z0-9_-]`**
 * (`docs/mercadopago-estados.md`). Ninguna de las formas de wompi cabe. Por eso aquí se envía el SUFIJO del ID
 * global (el UUID, 36 caracteres del alfabeto permitido) con un prefijo propio:
 *
 *     saleor-5f0c2a1e-8b7d-4c3a-9e21-0a1b2c3d4e5f   (43 caracteres)
 *
 * El prefijo distingue nuestros pagos de los de otra integración que comparta la cuenta de Mercado Pago. La ida
 * solo acepta un ID global CANÓNICO (re-codificarlo da exactamente el mismo texto): así la inversa reconstruye el
 * mismo ID, byte a byte, y `transactionEventReport` lo resolverá.
 */

const PREFIJO_TRANSACTION_ITEM = 'TransactionItem:'
const PREFIJO_REFERENCIA = 'saleor-'
/** Regla de Mercado Pago para `external_reference`. */
const LONGITUD_MAXIMA = 64
const SUFIJO = new RegExp(`^[A-Za-z0-9_-]{1,${LONGITUD_MAXIMA - PREFIJO_REFERENCIA.length}}$`)

function idGlobal(sufijo: string): string {
  return Buffer.from(`${PREFIJO_TRANSACTION_ITEM}${sufijo}`, 'utf8').toString('base64')
}

/**
 * ID de transacción de Saleor → `external_reference` de Mercado Pago.
 * @throws TypeError si el ID no es un ID global canónico de `TransactionItem` con un sufijo que quepa en la regla.
 *   Quien llama lo trata como fallo antes de tocar Mercado Pago.
 */
export function referenciaParaMercadoPago(transactionId: string): string {
  const decodificado = Buffer.from(transactionId, 'base64').toString('utf8')
  const sufijo = decodificado.startsWith(PREFIJO_TRANSACTION_ITEM) ? decodificado.slice(PREFIJO_TRANSACTION_ITEM.length) : ''
  if (!SUFIJO.test(sufijo) || idGlobal(sufijo) !== transactionId) {
    throw new TypeError('ID de transacción de Saleor sin la forma esperada: no se puede derivar la referencia')
  }
  return `${PREFIJO_REFERENCIA}${sufijo}`
}

/**
 * Inversa: `external_reference` → ID global de la transacción de Saleor, o `undefined` si la referencia no es
 * nuestra. **Contrato: NUNCA lanza** (la referencia llega de un tercero).
 */
export function transactionIdDesdeReferencia(referencia: unknown): string | undefined {
  if (typeof referencia !== 'string' || !referencia.startsWith(PREFIJO_REFERENCIA)) return undefined
  const sufijo = referencia.slice(PREFIJO_REFERENCIA.length)
  return SUFIJO.test(sufijo) ? idGlobal(sufijo) : undefined
}
