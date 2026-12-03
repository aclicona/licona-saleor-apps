# Mercado Pago: API, firma de notificaciones y estados (B-430 parte 2, B-2819)

Consulta de la documentación oficial de Mercado Pago Colombia: **2026-12-03**. Este documento convierte en hechos
(o en `[NV]` explícitos) lo que el plan de Fable de B-430 dejó sin verificar. Código que lo implementa:
`src/mercadopago/cliente.ts`, `src/mercadopago/firma.ts`, `src/mercadopago/estados.ts`.

**Cómo se leyó.** Las páginas HTML del portal cargan las pestañas («sin SDK», cURL) con JavaScript y no se dejan
leer de forma automática. Se usaron las versiones `.md` que el propio portal publica y enumera en su índice oficial
`https://www.mercadopago.com.co/developers/llms.txt`. Aunque la ruta es `/es/`, ese texto está en inglés; las citas
de abajo son traducciones.

Abreviaturas de las URLs:

- **REF** = `https://www.mercadopago.com.co/developers/es/reference/online-payments/checkout-pro-preferences/`
- **DOC** = `https://www.mercadopago.com.co/developers/es/docs/checkout-pro-preferences/`

## Endpoints que usa el cliente

Todos van contra `https://api.mercadopago.com` con `Authorization: Bearer <access_token>` (verificado en los ejemplos
cURL de todas las referencias de abajo).

| Operación | Petición | Verificado | Fuente |
|---|---|---|---|
| Crear preferencia (Checkout Pro) | `POST /checkout/preferences` | Sí | REF`create-preference/post.md` |
| Obtener pago | `GET /v1/payments/{id}` | Sí | REF`get-payment/get.md` |
| Buscar pagos | `GET /v1/payments/search?external_reference=…&sort=date_created&criteria=desc` | Sí, sin `limit`/`offset` | REF`search-payments/get.md` |
| Reembolsar | `POST /v1/payments/{id}/refunds` | Sí | REF`create-refund/post.md`; DOC`additional-settings/refunds-and-cancellations.md` |
| Cancelar | `PUT /v1/payments/{id}` con `{"status":"cancelled"}` | Sí | REF`create-cancellation/put.md`; DOC`additional-settings/refunds-and-cancellations.md` |

### Crear preferencia

- Campos que enviamos: `items[]` (`title`, `quantity`, `unit_price`, `currency_id`), `external_reference`,
  `notification_url`, `back_urls` (`success`, `pending`, `failure`), `auto_return` (`approved` o `all`), `expires`,
  `expiration_date_to`. La referencia los marca todos como opcionales.
- `external_reference`: **máximo 64 caracteres, solo letras, números, `-` y `_`**. El cliente lo valida antes de
  enviar (y también en la búsqueda). Implicación para la parte 3: la referencia derivada del id de transacción de
  Saleor tiene que caber en esa regla.
- `notification_url` y `back_urls` tienen que ser **HTTPS**; si son HTTP, MP las descarta. `notification_url` admite
  como máximo 248 caracteres. El cliente rechaza cualquier URL que no sea `https:` antes de enviar.
- Formato de fecha `yyyy-MM-dd'T'HH:mm:ssz`; el ejemplo oficial es `2022-11-17T09:37:52.000-04:00`. El cliente envía la
  misma forma con el desfase de Colombia: `…T05:30:00.000-05:00`.
- Respuesta: `id` (texto, p. ej. `036151801-2484cd71-…`), `init_point` y `sandbox_init_point`. La doc dice de
  `sandbox_init_point` que **no se use**: las pruebas también van por `init_point`. El cliente solo lee `id` e
  `init_point`.

### Obtener pago

`id` es numérico. Campos que lee el cliente: `status`, `status_detail` (p. ej. `accredited`, `partially_refunded`,
`pending_capture`, `by_collector`), `external_reference`, `transaction_amount`, `transaction_amount_refunded`,
`currency_id`.

### Buscar pagos por `external_reference`

- Parámetros documentados: `sort` (`date_approved`, `date_created`, `date_last_updated`, `id`, `money_release_date`),
  `criteria` (`asc`/`desc`), `external_reference`, `range`, `begin_date`/`end_date` (por defecto `NOW-3MONTHS` y
  `NOW`), `store_id`, `pos_id`, `collector.id`, `payer.id`. Respuesta: `{"paging":{"total","limit","offset"},"results":[…]}`.
  Solo devuelve pagos de los últimos 12 meses.
- **Desvío del plan:** `limit` y `offset` **no** figuran como parámetros, solo en los ejemplos de SDK
  (`offset: 0, limit: 30`) y en la respuesta. El cliente no los envía y, si `paging.total` supera los resultados
  recibidos, lanza `MercadoPagoRespuestaInvalida`: una página incompleta podría esconder el pago aprobado.
  Consecuencia para la parte 5: una referencia con más pagos que una página (≈30 según los ejemplos de SDK, p. ej. un
  bot que reintenta) hará fallar esta búsqueda siempre; tratarlo como revisión humana, no como reintento infinito.
- Como en wompi (B-1095), el cliente vuelve a filtrar por `external_reference` EXACTA. Una fila de otra referencia se
  descarta; una fila de ESTA referencia sin la forma documentada lanza (podría ser el pago aprobado).

### Reembolsar

Sin `amount` (cuerpo vacío) es un reembolso total; con `amount`, parcial. Respuesta: `id` (numérico), `payment_id`,
`amount`, `status` (`approved`, `in_process`, `rejected`, `cancelled`, `authorized`), `refund_mode`, `date_created`.
Plazo: 180 días desde la aprobación, y la cuenta necesita saldo suficiente.

### Cancelar

`PUT /v1/payments/{id}` con `{"status":"cancelled"}`; el campo «solo acepta el estado `cancelled`». **La doc se
contradice:** la referencia de la API lo permite en `pending`, `in_process` y `authorized`; la guía de Checkout Pro
solo en `pending` e `in_process`, y dice que los pagos pendientes vencen solos a los 30 días. El cliente no filtra
por estado; la parte 5 debe cancelar solo `pending`/`in_process` (ruling de Fable: CANCEL solo en esos dos).

### `X-Idempotency-Key`

Documentada como **obligatoria** en `POST /v1/payments/{id}/refunds` (error 4292 si falta) y en `POST /v1/payments`
(`https://www.mercadopago.com.co/developers/es/reference/online-payments/checkout-api-payments/create-payment/post.md`),
con UUID v4 sugerido. **No aparece** en crear preferencia, obtener pago, búsqueda ni cancelación.

- El cliente la exige en todas sus escrituras (preferencia, reembolso, cancelación).
- **[NV] no verificado: que MP respete la clave al crear preferencias o al cancelar** (no está documentado ahí). La
  parte 3 no puede contar con ella para no duplicar preferencias; la guardia es buscar por `external_reference`.

## Firma de las notificaciones (`x-signature`)

Fuentes: guía general de webhooks
`https://www.mercadopago.com.co/developers/es/docs/checkout-api-payments/additional-content/your-integrations/notifications/webhooks.md`
y guía de Checkout Pro DOC`payment-notifications.md`.

- La cabecera `x-signature` llega como `ts=…,v1=…`, partes separadas por `,`. `ts` es un timestamp en
  **milisegundos**; `v1` es la firma.
- Manifiesto (guía general): `id:[data.id_url];request-id:[x-request-id_header];ts:[ts_header];`. `data.id` sale de la
  query de la URL notificada; `request-id` de la cabecera `x-request-id`; `ts` de `x-signature`. La guía de Checkout
  Pro lo escribe con llaves (`id:{data.id};request-id:{x-request-id};ts:{ts};`): es la misma plantilla.
- Minúsculas: «si `data.id` llega con caracteres alfanuméricos en mayúscula, convertirlo a minúsculas» (guía general;
  en la de Checkout Pro solo aparece en el código de ejemplo con `.lower()`).
- HMAC-SHA256 en hexadecimal, con la clave secreta como clave y el manifiesto como mensaje. La guía de Checkout Pro
  pide comparar en tiempo constante y responder 200 si coincide o 401 si no.
- **Desvío consciente:** la doc dice que si falta `data.id` o `x-request-id` se quiten del manifiesto. `firma.ts`
  **rechaza** en ese caso (`DATA_ID_AUSENTE`, `REQUEST_ID_AUSENTE`): sin `data.id` la firma no liga la notificación a
  ningún pago. Además rechaza un `data.id` con `;` o `:`. Si en la parte 4 se ve que MP omite `x-request-id` en
  notificaciones legítimas, se revisa esta postura con esa evidencia.
- La antigüedad de `ts` (repeticiones) no la comprueba `firma.ts`; la decide la parte 4.

### Cuerpo de la notificación de pago

`{"action":"payment.updated","api_version":"v1","data":{"id":"123456"},"date_created":…,"id":…,"live_mode":false,"type":"payment","user_id":…}`,
con la query `?data.id=123456&type=payment`. Hay que responder 200 o 201 en menos de 22 s; si no, MP reintenta
(15 min, 30 min, 6 h, 48 h, 96 h…). Tras confirmar la recepción la doc indica consultar `GET /v1/payments/{id}`: el
cuerpo **nunca** es la verdad (ruling de Fable). Con pagos de dos medios también hay que procesar `merchant_orders`
(fuera del alcance de Checkout Pro con un solo medio). Fuente: DOC`payment-notifications.md`.

## Estados de pago y su mapeo a Saleor

Fuente: REF`get-payment/get.md`. Mapeo en `src/mercadopago/estados.ts` (`resultadoParaEstado`); solo usa tipos de
evento que ya usa `apps/wompi`.

| `status` | Descripción oficial | Resultado en Saleor |
|---|---|---|
| `pending` | El usuario no ha completado el pago | `CHARGE_ACTION_REQUIRED` |
| `approved` | Aprobado y acreditado | `CHARGE_SUCCESS` |
| `authorized` | Autorizado, aún no capturado | `CHARGE_ACTION_REQUIRED` (la App solo cobra; autorizado no es dinero cobrado) |
| `in_process` | En revisión | `CHARGE_ACTION_REQUIRED` |
| `in_mediation` | El usuario inició una disputa | revisión humana (sin evento) |
| `rejected` | Rechazado; el usuario puede reintentar | `CHARGE_ACTION_REQUIRED` (ruling de Fable: no es final, el comprador reintenta en la misma preferencia) |
| `cancelled` | Cancelado por una de las partes o expirado | `CHARGE_FAILURE` |
| `refunded` | Devuelto al usuario | `REFUND_SUCCESS` |
| `charged_back` | Contracargo en la tarjeta del comprador | revisión humana (sin evento) |
| cualquier otro valor | — | desconocido: nunca se traduce en evento |

Por qué `rejected` no es `CHARGE_FAILURE`: ese evento es final en Saleor (tras él no vuelve a llamar a
`transactionProcess`, ver `apps/wompi/docs/wompi-estados.md`, B-1057) y la propia doc dice que el usuario puede
reintentar. La transacción la cierran el pago aprobado posterior o la conciliación al vencer la preferencia (partes 3
y 5). `in_mediation` y `charged_back` no se traducen solos: marcar fallo «des-pagaría» un pedido en disputa que puede
ganarse e ignorarlo escondería un contracargo.

## Importes en COP

**[NV] no verificado: que MP Colombia exija pesos enteros.** La referencia de crear preferencia dice de `unit_price`
«puede tener dos decimales o ninguno», sin excepción para Colombia (su ejemplo usa `"currency_id":"COP","unit_price":"24.50"`).
La guía de IVA para Colombia (DOC`additional-settings/iva-colombia.md`) muestra `unit_price` como número (`10000`) y exige
que `taxes.value` sea entero. No se encontró regla oficial de enteros en COP ni montos mínimos o máximos.

Pesos ENTEROS es una **decisión de la App** (`src/lib/money.ts`, parte 1), no un requisito de MP: el COP no usa
decimales en la práctica y un importe con decimales se rechaza en vez de redondearse. Sigue pendiente la decisión
de la parte 3 sobre el residuo de punto flotante de Saleor.

## Lo que sigue sin verificar

- `[NV]` Idempotencia de `X-Idempotency-Key` en preferencias y cancelación: no documentada ahí.
- `[NV]` Pesos enteros obligatorios en COP: no hay regla oficial (ver arriba).
- `[NV]` Comportamiento real de todo lo anterior contra la API: esta parte no hace ninguna llamada real. Lo confirmará la
  cuenta de pruebas de Mercado Pago (B-2824, Andrés).
