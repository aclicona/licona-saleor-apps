/**
 * Manifiesto de la App de facturación electrónica (Siigo) — B-440.
 *
 * Vive aparte de `index.ts` para poder importarlo sin arrancar el servidor
 * (`scripts/validar-subscriptions.mjs` valida la `query` contra el esquema del fork).
 *
 * La subscription pide SOLO el id del pedido, a propósito: el webhook es la señal
 * «este pedido quedó pagado», no la fuente de los datos de la factura. La parte 3
 * leerá el pedido completo (y su `privateMetadata` de idempotencia) con el token
 * de la App en el momento de emitir, así que un payload viejo o reintentado nunca
 * factura datos rancios, y el cuerpo del webhook no lleva datos personales.
 */
export const RUTA_WEBHOOK_ORDER_FULLY_PAID = '/api/webhooks/order-fully-paid'

export function construirManifiesto(APP_URL: string) {
  return {
    id: 'app.licona.facturacion-siigo',
    version: '0.1.0',
    name: 'Facturación electrónica (Siigo)',
    about: 'Emite la factura electrónica DIAN en Siigo cuando un pedido queda pagado',
    // MANAGE_ORDERS: recibir ORDER_FULLY_PAID y (parte 3) leer el pedido y
    // escribir la marca de idempotencia en su privateMetadata.
    permissions: ['MANAGE_ORDERS'],
    appUrl: APP_URL,
    tokenTargetUrl: `${APP_URL}/api/register`,
    webhooks: [
      {
        name: 'Factura electrónica al pagar el pedido',
        asyncEvents: ['ORDER_FULLY_PAID'],
        isActive: true,
        targetUrl: `${APP_URL}${RUTA_WEBHOOK_ORDER_FULLY_PAID}`,
        query: `subscription {
  event {
    ... on OrderFullyPaid {
      order {
        id
      }
    }
  }
}`,
      },
    ],
    extensions: [],
    requiredSaleorVersion: '>=3.22.0',
  }
}
