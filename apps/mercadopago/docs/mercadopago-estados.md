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
| Obtener preferencia (parte 3) | `GET /checkout/preferences/{id}` | Sí (consulta del 2026-12-03, parte 3) | REF`get-preference/get.md` |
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
- **Parte 4 (B-2821, `src/webhooks/mercadopago-incoming.ts`):** no se acota la antigüedad de `ts`. Una notificación
  repetida solo provoca otra consulta de `GET /v1/payments/{id}` (la verdad) y, a lo sumo, un `transactionEventReport`
  idempotente; acotarla sin saber cómo firma MP sus reintentos (`[NV]`) podría rechazar reintentos legítimos. La
  postura de rechazo sin `x-request-id` se mantiene hasta tener evidencia de la cuenta de pruebas (B-2824).
- **Segundo pago aprobado (parte 4, revisión de seguridad):** si la transacción de Saleor ya tiene un `CHARGE_SUCCESS` con
  otro `pspReference` (otro pago de la misma preferencia), el nuevo pago aprobado **se reporta igual** —el dinero queda
  visible en Saleor y es reembolsable desde allí— y se deja un `fatal` con `revisionHumana: true` (posible doble cobro),
  sin datos del pagador. Firma inválida → `error` con `revisionHumana: true`; un `data.id` firmado no numérico → 200 +
  revisión humana. Los errores se loguean por clase y status, nunca el objeto (el cuerpo de error de MP no se valida).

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
decimales en la práctica y un importe con decimales se rechaza en vez de redondearse.

**Ruido decimal de Saleor (decisión de la parte 3, B-2820).** Saleor guarda 3 decimales y puede entregar
`120000.004`. `pesosCopDesdeSaleor` (la que usan los handlers con `action.amount`) redondea al peso **solo si el
residuo es menor que medio centavo** (`TOLERANCIA_RUIDO_COP = 0.005`); con un residuo mayor (`120000.5`, `19.99`,
`120000.01`) lanza y el inicio responde `CHARGE_FAILURE` sin tocar MP. Medio centavo y no uno: en IEEE-754
`120000.01 - 120000` da `0.0099999…` y un umbral de un centavo dejaría pasar un centavo real. El cliente sigue usando
`pesosCop` (estricta) justo antes de enviar. A Saleor se le devuelve siempre el `action.amount` recibido.

## Inicio y proceso del pago (parte 3, B-2820)

Código: `src/webhooks/transaction-initialize.ts`, `transaction-process.ts`, `transaction-charge.ts`,
`src/lib/referencia.ts`, `src/lib/guardia-segundo-cobro.ts`. Todo detrás de `MERCADOPAGO_ACTIVA=true`: apagada, los
seis webhooks responden lo de la parte 1 y ningún handler tiene cliente (solo `webhooks/sincronos.ts` lo construye).
Activa, `config.ts` exige además `APP_URL` y `STOREFRONT_URL` https (se leen del entorno sin el default
`http://localhost:3004` de `index.ts`): si faltan o son http, el arranque se aborta nombrándolas.

`init_point` (al crear y al releer la preferencia) solo se acepta `https:` y en `mercadopago.com`,
`mercadopago.com.co` o sus subdominios (los ejemplos oficiales usan `www.mercadopago.com` y
`sandbox.mercadopago.com`); otro destino es respuesta inválida.

### `external_reference`

El ID global de una transacción de Saleor mide 72 caracteres (`base64("TransactionItem:<uuid>")`, con `==`); la
codificación de wompi (`base64url` del ID) da 96. Ninguna cabe en los 64 `[A-Za-z0-9_-]` de MP. Se envía
`saleor-<uuid>` (43 caracteres): el sufijo del ID global con un prefijo propio que distingue nuestros pagos de los de
otra integración en la misma cuenta. La ida solo acepta un ID canónico (re-codificarlo da el mismo texto), así que la
inversa `transactionIdDesdeReferencia` reconstruye el ID byte a byte; nunca lanza.

### `TRANSACTION_INITIALIZE_SESSION`

1. Moneda distinta de COP, importe ≤ 0, decimales reales o ID no codificable → `CHARGE_FAILURE` sin tocar MP.
2. Guardia de segundo cobro (abajo) → `CHARGE_FAILURE` «Ya hay un pago en curso…» o «…reintente».
3. `POST /checkout/preferences` con `external_reference`, `notification_url` = `APP_URL` +
   `/api/webhooks/mercadopago-incoming` (la ruta la registra la parte 4), `back_urls` = `STOREFRONT_URL` +
   `/checkout/orden/<id de transacción>` (las tres; como el `redirectUrl` de wompi), `auto_return: approved`,
   vigencia 30 min y `X-Idempotency-Key: preferencia-<referencia>` (determinista por transacción).
   **No se envía `date_of_expiration`** (la vigencia de los pagos en efectivo): `[NV]` no figura en la referencia de
   crear preferencia (consulta del 2026-12-03: solo `expires`, `expiration_date_from`, `expiration_date_to`). Por eso
   un pago en efectivo puede quedar `pending` días tras vencer la preferencia; la guardia lo cubre (abajo).
4. Éxito → `CHARGE_ACTION_REQUIRED`, `pspReference` = id de la preferencia, `data.url` = `init_point`.
5. Cualquier fallo al crear (4xx, 5xx, red, plazo, respuesta inválida, URL no https) → `CHARGE_FAILURE`. A
   diferencia de wompi, crear una preferencia no mueve dinero y, si la respuesta no llegó, nadie tiene su
   `init_point`: una preferencia huérfana no la puede pagar nadie.

### Guardia de segundo cobro

Calcada de wompi (B-2616) con dos cambios: las transacciones del checkout llegan en el payload (la subscription de
inicio pide `recipient { id }` y `sourceObject.transactions`, los mismos campos que la query de wompi; validada contra
el esquema del fork), y cada candidata se consulta por su `external_reference`. Candidatas: otras transacciones del
checkout creadas por esta App y sin resultado final; las que tienen preferencia (`pspReference` en la transacción o
en un evento) **sin tope de edad** — un pago en efectivo queda `pending` días —, las que no, solo si tienen menos de
30 min. Máximo 5, las más recientes, consultas en paralelo con tope de 4 s. Bloquean los pagos `approved`,
`authorized`, `pending`, `in_process` e `in_mediation`; si MP no contesta sobre alguna, bloquea con «reintente».
Ventana de carrera de wompi: una candidata sin pagos creada hace menos de 30 s y anterior a la transacción actual
bloquea con «pago en curso» (el comprador puede estar pagándola ahora). Sin datos del checkout deja pasar
(fail-open, como wompi).

**Riesgo conocido:** pasados esos 30 s, una candidata con la preferencia aún vigente y **sin pagos** no bloquea, así
que el comprador puede tener dos preferencias pagables a la vez (dos pestañas). Si paga ambas hay doble cobro;
`transaction-process` lo detecta dentro de una misma transacción (varios `approved` → revisión humana en el log),
pero no entre dos. La conciliación de la parte 5 debe mirarlo. Con más de 5 candidatas con preferencia, las más
antiguas no se consultan.

### `TRANSACTION_PROCESS_SESSION`

Busca los pagos por `external_reference` (más recientes primero). Nunca responde `CHARGE_FAILURE`.

| Pagos encontrados | Respuesta |
|---|---|
| `approved` con el importe (pesos) y COP | `CHARGE_SUCCESS`, `pspReference` = id del pago, `actions: [REFUND]` |
| varios `approved` | el más reciente + `revisionHumana` en el log (posible doble cobro) |
| `approved` con otro importe o moneda, o `action.currency` ≠ COP | no es éxito: sigue como sin aprobado + `revisionHumana` |
| `pending` / `in_process` / `authorized` | `CHARGE_ACTION_REQUIRED` «pendiente», `data.url` |
| `rejected` (y nada mejor) | `CHARGE_ACTION_REQUIRED` «puede reintentar», `data.url` = el MISMO `init_point` |
| ninguno, o solo `cancelled` | `CHARGE_ACTION_REQUIRED` «aún no hay pago», `data.url` |
| `in_mediation` / `charged_back` / `refunded` sin aprobado | `CHARGE_ACTION_REQUIRED` + `revisionHumana` |
| búsqueda fallida (red, 5xx, plazo) | `CHARGE_ACTION_REQUIRED` «desconocido», sin `data` |
| búsqueda con más de una página | igual, con `revisionHumana` y el motivo en el log |

`data.url` se relee con `GET /checkout/preferences/{pspReference}`; si falla o no hay `pspReference`, se responde
sin `data`. `pspReference` se conserva (preferencia) mientras no haya pago aprobado.

`TRANSACTION_CHARGE_REQUESTED`: `CHARGE_FAILURE` fijo («Mercado Pago cobra al pagar…»): Checkout Pro no tiene
autorización separada que capturar.

Las respuestas representativas están congeladas en `contrato-respuestas/` y pasan el validador
`scripts/contrato-respuestas/validar.py` del repo raíz de ecommerce.

## Lo que sigue sin verificar

- `[NV]` Idempotencia de `X-Idempotency-Key` en preferencias y cancelación: no documentada ahí. Si MP la ignora al
  crear preferencias, un reintento crea una segunda preferencia con la misma `external_reference`: sus pagos
  aparecen igual en la búsqueda de `transaction-process`.
- `[NV]` `date_of_expiration` en preferencias (vigencia de los pagos en efectivo): no documentado en crear preferencia;
  no se envía.
- `[NV]` Que MP acepte `external_reference` con la forma `saleor-<uuid>` y las `back_urls` con `=` en la ruta (el ID
  global de Saleor): cumple la regla documentada, pero nunca se ha enviado a la API real.
- `[NV]` Pesos enteros obligatorios en COP: no hay regla oficial (ver arriba).
- `[NV]` Comportamiento real de todo lo anterior contra la API: esta parte no hace ninguna llamada real. Lo confirmará la
  cuenta de pruebas de Mercado Pago (B-2824, Andrés).
