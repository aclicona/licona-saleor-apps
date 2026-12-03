/**
 * Lo que los handlers y la guardia necesitan del cliente de Mercado Pago (B-430 parte 3, B-2820).
 *
 * Existe para que solo `webhooks/sincronos.ts` importe `cliente.ts` (y solo con la App encendida): el resto depende
 * de esta forma, y un doble de prueba la cumple sin red. Lo vigila `sin-red.test.ts`.
 */
import type { MercadoPagoClient } from './cliente.js'

export type { PagoMercadoPago, PreferenciaMercadoPago, ReembolsoMercadoPago } from './cliente.js'

export type ClienteMercadoPago = Pick<
  MercadoPagoClient,
  | 'crearPreferencia'
  | 'obtenerPreferencia'
  | 'buscarPagosPorReferencia'
  | 'obtenerPago'
  // Parte 5 (B-2822): reembolso, anulación y conciliación de reembolsos pendientes.
  | 'reembolsar'
  | 'cancelar'
  | 'listarReembolsos'
  | 'vencerPreferencia'
>
