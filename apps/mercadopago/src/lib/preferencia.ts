/**
 * Lo que comparten el inicio, la anulación y la guardia de segundo cobro sobre la preferencia de Checkout Pro. Vive en
 * `lib/` porque la guardia la importa `webhooks/transaction-initialize.ts`: desde allí habría un ciclo de imports.
 */

/** Vigencia de la preferencia de Checkout Pro (ruling de Fable: ~30 min). */
export const EXPIRACION_PREFERENCIA_MS = 30 * 60_000

/** Holgura de reloj entre Mercado Pago y este proceso antes de dar la preferencia por vencida. */
export const HOLGURA_RELOJ_MS = 5 * 60_000

/** `pspReference` con forma de id de preferencia (no un id numérico de pago): `<collector>-<uuid>` en la práctica. */
export const PSP_PREFERENCIA = /^(?!\d+$)[A-Za-z0-9_-]{1,128}$/
