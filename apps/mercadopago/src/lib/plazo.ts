import { PLAZO_WEBHOOK_SINCRONO_MS } from '@licona/webhook-utils'

/**
 * Plazo global de los handlers síncronos ante Saleor (B-1078/B-1080), como en `apps/wompi/src/lib/plazo.ts`.
 * La constante y `crearPlazo` viven en `@licona/webhook-utils`. En la parte 1 ningún handler hace red
 * después de verificar la firma, pero todos abren el plazo en su primera línea igual: la parte 3 pasará
 * `plazo.signal` al cliente de Mercado Pago y `contrato-plazo.test.ts` ya lo vigila.
 */
export const PLAZO_GLOBAL_MS = PLAZO_WEBHOOK_SINCRONO_MS
