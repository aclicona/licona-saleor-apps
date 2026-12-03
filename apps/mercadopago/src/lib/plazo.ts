import { PLAZO_WEBHOOK_SINCRONO_MS } from '@licona/webhook-utils'

/**
 * Plazo global de los handlers síncronos ante Saleor (B-1078/B-1080), como en `apps/wompi/src/lib/plazo.ts`.
 * La constante y `crearPlazo` viven en `@licona/webhook-utils`. Todos los handlers abren el plazo en su
 * primera línea (`manejador-firmado.ts`) y pasan `plazo.signal` a cada llamada a Mercado Pago (parte 3);
 * `contrato-plazo.test.ts` lo vigila, con Mercado Pago colgado incluido.
 */
export const PLAZO_GLOBAL_MS = PLAZO_WEBHOOK_SINCRONO_MS
