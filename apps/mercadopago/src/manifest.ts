/**
 * Manifiesto de la App de pagos Mercado Pago — B-430.
 *
 * Vive aparte de `index.ts` para poder importarlo sin arrancar el servidor
 * (`scripts/validar-subscriptions.mjs` valida las `query` contra el esquema del fork).
 *
 * Los 6 webhooks síncronos de una pasarela (ver «Payment App Pattern» en CLAUDE.md) con las
 * subscriptions copiadas LITERALMENTE de `apps/wompi/src/manifest.ts`: el mismo contrato de payload
 * que ya funciona contra el fork. Ampliaciones (parte 3, B-2820): TRANSACTION_INITIALIZE_SESSION pide
 * además `recipient { id }` y las transacciones del checkout, que la guardia de segundo cobro lee del
 * payload en vez de consultarlas a Saleor (los mismos campos que la query `TransaccionesDeCheckout` de
 * wompi), y TRANSACTION_PROCESS_SESSION pide `action.currency` (un cobro solo es éxito en COP, L-2).
 * Saleor congela la query al instalar (B-406): un cambio aquí exige reinstalar la App.
 */

/** Rutas de los webhooks síncronos; `index.ts` registra un handler en cada una. */
export const RUTAS_WEBHOOKS = {
  paymentGatewayInitialize: '/api/webhooks/payment-gateway-initialize-session',
  transactionInitialize: '/api/webhooks/transaction-initialize-session',
  transactionProcess: '/api/webhooks/transaction-process-session',
  transactionCharge: '/api/webhooks/transaction-charge-requested',
  transactionRefund: '/api/webhooks/transaction-refund-requested',
  transactionCancel: '/api/webhooks/transaction-cancelation-requested',
} as const

export function construirManifiesto(APP_URL: string) {
  return {
    id: 'app.licona.mercadopago',
    version: '0.1.0',
    name: 'Mercado Pago',
    about: 'Pasarela de pagos Mercado Pago (Checkout Pro). Apagada por defecto (MERCADOPAGO_ACTIVA).',
    // Mismos permisos que wompi: HANDLE_PAYMENTS para los webhooks de transacción y
    // HANDLE_CHECKOUTS para PAYMENT_GATEWAY_INITIALIZE_SESSION sobre el checkout.
    permissions: ['HANDLE_PAYMENTS', 'HANDLE_CHECKOUTS'],
    appUrl: APP_URL,
    tokenTargetUrl: `${APP_URL}/api/register`,
    webhooks: [
      {
        name: 'Payment Gateway Initialize Session',
        syncEvents: ['PAYMENT_GATEWAY_INITIALIZE_SESSION'],
        isActive: true,
        targetUrl: `${APP_URL}/api/webhooks/payment-gateway-initialize-session`,
        query: `subscription {
  event {
    ... on PaymentGatewayInitializeSession {
      sourceObject {
        ... on Checkout { id }
      }
      data
      amount
    }
  }
}`,
      },
      {
        name: 'Transaction Initialize Session',
        syncEvents: ['TRANSACTION_INITIALIZE_SESSION'],
        isActive: true,
        targetUrl: `${APP_URL}/api/webhooks/transaction-initialize-session`,
        query: `subscription {
  event {
    ... on TransactionInitializeSession {
      transaction { id pspReference }
      recipient { id }
      sourceObject {
        ... on Checkout {
          id
          email
          transactions {
            id
            pspReference
            createdAt
            createdBy { __typename ... on App { id } }
            events {
              type
              pspReference
              createdBy { __typename ... on App { id } }
            }
          }
        }
      }
      data
      action { amount currency }
    }
  }
}`,
      },
      {
        name: 'Transaction Process Session',
        syncEvents: ['TRANSACTION_PROCESS_SESSION'],
        isActive: true,
        targetUrl: `${APP_URL}/api/webhooks/transaction-process-session`,
        query: `subscription {
  event {
    ... on TransactionProcessSession {
      transaction { id pspReference }
      action { amount currency }
      data
    }
  }
}`,
      },
      {
        name: 'Transaction Charge Requested',
        syncEvents: ['TRANSACTION_CHARGE_REQUESTED'],
        isActive: true,
        targetUrl: `${APP_URL}/api/webhooks/transaction-charge-requested`,
        query: `subscription {
  event {
    ... on TransactionChargeRequested {
      transaction { id pspReference }
      action { amount }
    }
  }
}`,
      },
      {
        name: 'Transaction Refund Requested',
        syncEvents: ['TRANSACTION_REFUND_REQUESTED'],
        isActive: true,
        targetUrl: `${APP_URL}/api/webhooks/transaction-refund-requested`,
        query: `subscription {
  event {
    ... on TransactionRefundRequested {
      transaction { id pspReference }
      action { amount currency }
      idempotencyKey
    }
  }
}`,
      },
      {
        name: 'Transaction Cancelation Requested',
        syncEvents: ['TRANSACTION_CANCELATION_REQUESTED'],
        isActive: true,
        targetUrl: `${APP_URL}/api/webhooks/transaction-cancelation-requested`,
        query: `subscription {
  event {
    ... on TransactionCancelationRequested {
      transaction { id pspReference }
      action { amount currency }
      idempotencyKey
    }
  }
}`,
      },
    ],
    extensions: [],
    // 3.23: `idempotencyKey` de los eventos de reembolso y anulación (revisión de seguridad H1, B-2822).
    requiredSaleorVersion: '>=3.23.0',
  }
}
