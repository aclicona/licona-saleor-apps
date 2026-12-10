# Mercado Pago: API, firma de notificaciones y estados (B-430 partes 2-5)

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
| Vencer preferencia (parte 5, M1) | `PUT /checkout/preferences/{id}` con `{"expires":true,"expiration_date_to":<ahora>}` | Campos documentados (consulta del 2026-12-03); **efecto sobre pagos ya iniciados `[NV]`** | REF`update-preference/put.md` |
| Listar reembolsos de un pago (parte 5) | `GET /v1/payments/{id}/refunds` | Existe (consulta del 2026-12-03); **forma `[NV]`** | `https://www.mercadopago.com.co/developers/en/reference/online-payments/checkout-api-payments/get-refunds/get.md` |

### Crear preferencia

- Campos que enviamos: `items[]` (`title`, `quantity`, `unit_price`, `currency_id`), `external_reference`,
  `notification_url`, `back_urls` (`success`, `pending`, `failure`), `auto_return` (`approved` o `all`), `expires`,
  `expiration_date_to`, `payment_methods.excluded_payment_types`. La referencia los marca todos como opcionales.
- **Sin pagos en efectivo (B-2824, decisión de Andrés del 2026-12-04).** Se envía
  `payment_methods: {excluded_payment_types: [{id: "ticket"}, {id: "atm"}]}` (constante `TIPOS_DE_PAGO_EXCLUIDOS`
  de `cliente.ts`): Checkout Pro no ofrece Efecty ni pago en cajero. Motivo: un pago en efectivo puede quedar
  `pending` días tras vencer la preferencia y complica evitar cobros dobles. PSE (`bank_transfer`) y tarjetas siguen.
  Fuente (consulta del 2026-12-04): REF`create-preference/post.md` documenta `payment_methods.excluded_payment_types`
  («Payment types excluded from the payment process. The payment types included here will not be available at
  checkout»), array de objetos con `id`; su ejemplo excluye `{"id": "ticket"}`. **`[NV]` `atm`:** no figura en el enum
  de `payment_type_id` de REF`get-payment/get.md` para Colombia (solo `ticket`, `bank_transfer`, `credit_card`,
  `debit_card`, `prepaid_card`, `digital_wallet`, `crypto_transfer`); se excluye por si MP lo usa en Colombia. Si la
  API rechazara crear la preferencia por ese id (400), quitar `atm` de la constante: la primera preferencia en la
  cuenta de pruebas lo dirá.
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

Parte 5 (consulta del 2026-12-03 de `…/reference/online-payments/checkout-api-payments/create-refund/post.md`,
`get-refunds/get.md`, `get-refund/get.md`, `create-cancellation/put.md` y `get-payment/get.md`): errores
documentados al crear — 400/2063 (estado del pago no válido), 404/2024 (pago demasiado antiguo), 404/3024 (parcial no
admitido), 404/4296 (ya reembolsado), 404/4293 (estado no válido), 404/2000 (pago inexistente). Todos son 4xx: el
handler los trata como rechazo cierto. `GET /v1/payments/{id}/refunds` existe, pero **su ejemplo oficial muestra un
objeto, no un array** `[NV]`: el cliente exige un array de reembolsos con `id` y lanza si no (la conciliación lo deja
para revisión humana, nunca lo lee como «sin reembolsos»). `GET /v1/payments/{id}` incluye `payment_type_id`
(`ticket` = efectivo, `bank_transfer`, `credit_card`, `debit_card`, `prepaid_card`, `digital_wallet`,
`crypto_transfer`) y `payment_method_id`.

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
- **[NV] no documentado: qué devuelve un reintento con la MISMA clave en reembolsos, ni cuánto la retiene MP.** La
  parte 5 no reintenta por su cuenta y, si no hay respuesta, deja la decisión a la conciliación. La clave deriva del
  `idempotencyKey` del evento de Saleor (abajo): los reintentos de ENTREGA de Saleor llevan la misma.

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
   un pago en efectivo puede quedar `pending` días tras vencer la preferencia; la guardia lo cubre (abajo). Desde
   B-2824 la preferencia además excluye los pagos en efectivo (`ticket`, `atm`; ver «Crear preferencia»), así que ese
   caso solo puede venir de preferencias anteriores al cambio; la guardia y la conciliación se mantienen igual.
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
30 min (las de otra App, más abajo). Máximo 5, las más recientes, consultas en paralelo con tope de 4 s. Bloquean los pagos `approved`,
`authorized`, `pending`, `in_process` e `in_mediation`; si MP no contesta sobre alguna, bloquea con «reintente».
Ventana de carrera de wompi: una candidata sin pagos creada hace menos de 30 s y anterior a la transacción actual
bloquea con «pago en curso» (el comprador puede estar pagándola ahora). Sin datos del checkout deja pasar
(fail-open, como wompi).

**Transacción actual de otra App (B-3068).** Primera comprobación: si la transacción que llega a iniciar está en
`sourceObject.transactions` con `createdBy` de una App distinta de `recipient.id` (clave de idempotencia reutilizada con
otra pasarela), se rechaza con «Este pago se inició con otro medio de pago» (`MENSAJE_TRANSACCION_AJENA`, copia literal
en el storefront), sin llamar a Mercado Pago, sin TTL ni condición de indicio de cobro, y con `warn`
`decision: transaccion_ajena`. La respuesta **no lleva `pspReference`, `data` ni `actions`**: un `CHARGE_FAILURE` con
`pspReference` es final y liberaría el cobro vivo de la otra pasarela. Fail-open: sin `recipient.id`, autor nulo o
usuario, transacción ausente o sin lista de transacciones.

La conciliación de cobros sigue el mismo criterio: un `CHARGE_FAILURE` sin `pspReference` cuyo autor no sea esta App no
da la transacción por cerrada.

**Transacción viva de otra App (B-3060).** Antes de consultar nada, una transacción del checkout creada por otra App
(p. ej. Wompi) rechaza el inicio con «Ya hay un pago en curso para este carrito» si cumple **todo**: no es la actual;
`createdBy` es una App distinta de esta (las de usuarios/staff se ignoran; sin `recipient.id` o sin autor, vale el
criterio de las propias); tiene indicio de cobro (`pspReference` real en la transacción o en un evento, o un
`CHARGE_ACTION_REQUIRED`); Saleor no le conoce resultado final (`CHARGE_SUCCESS`, o `CHARGE_FAILURE` con
`pspReference`, también el sintético `sin-cobro:…`); y su `createdAt` es de hace menos de **5 minutos** (`TTL_AJENA_MS`,
fijo, B-3061; no cuenta el último evento). No se llama a ninguna pasarela; queda un `warn` con el id. Consecuencia: quien
abandona el pago en la otra pasarela sin que esta reporte un fallo con `pspReference` espera como mucho 5 min para pagar
con Mercado Pago. A cambio, **el riesgo de doble cobro entre pasarelas empieza en el minuto 5** (una preferencia de
Mercado Pago sigue pagable 30 min). Entre los 5 y los 30 min se deja pasar y queda un `warn` con el id.

**Hueco residual:** un cobro pendiente de otra App con 5 min o más (o cuya transacción, reutilizada por un reintento,
tiene un `createdAt` viejo) ya no bloquea; dos inicios casi simultáneos en pasarelas distintas tampoco, porque ninguno
tiene aún indicio en Saleor. **Antes de encender Mercado Pago** hay que probar en real el cruce en ambos sentidos
(iniciar en Wompi e intentar con Mercado Pago, y al revés). En particular, la guardia de Wompi deja de bloquear por
un pago de Mercado Pago (efectivo `pending`, o una preferencia aún pagable) a los 5 min, aunque siga vivo.

**Un rechazo de tarjeta en Mercado Pago bloquea el paso a Wompi** hasta 5 min (no 30) desde el `createdAt` de la
transacción (el tope de Wompi para otra App): el rechazo llega como `CHARGE_ACTION_REQUIRED` («puede reintentar»), no como fallo
final. Este caso entra en la prueba real previa a encender Mercado Pago.

**Vencer la preferencia anterior (B-3070).** La fase de consultas decide igual que antes; solo si decide proceder
entra una segunda fase, para no dejar dos preferencias pagables a la vez (dos pestañas):

- Se vencen las preferencias de las transacciones propias creadas hace menos de 35 min (vigencia +
  `HOLGURA_RELOJ_MS`): las candidatas consultadas sin ningún estado que bloquee (también `refunded`, `charged_back` o
  uno desconocido) y las cerradas con `CHARGE_FAILURE` sin cobro, que la fase 1 no consulta. Los ids salen del
  `pspReference` de la transacción y de sus eventos con forma de preferencia (ni sintéticos ni numéricos), sin repetir
  y como mucho 5, las más recientes primero; si sobran, `warn` con `preferenciasSinVencer`.
- Por cada una: `PUT /checkout/preferences/{id}` con `expiration_date_to` = ahora − 60 s, nunca antes del `createdAt` de
  la transacción ni en el futuro (`X-Idempotency-Key`:
  `vencer-guardia-<hash de la anterior y la preferencia>-<hash de la actual>`) y después se repite la búsqueda de pagos
  (para las de `CHARGE_FAILURE` es la única). Un pago que bloquee → «Ya hay un pago en curso para este carrito».
- Un 2xx del PUT solo cuenta si el `expiration_date_to` devuelto, cuando viene, ya pasó; si no, «reintente» y
  `revisionHumana`. Si el PUT da 4xx se relee la preferencia con la misma regla (aquí el campo es obligatorio).
  Cualquier otro fallo (red, 5xx, plazo, relectura ilegible, segunda búsqueda caída) → «reintente».
- Tope de 3 s para toda la fase; si al terminar quedan menos de 4 s del plazo para crear, «reintente».
- La transacción anterior **no se cierra en Saleor**.

**Riesgos conocidos:**

- `[NV]` Que vencer por `PUT` impida pagos nuevos. Si no lo impide, siguen pudiendo quedar dos preferencias pagables y
  `transaction-process` solo detecta el doble cobro dentro de una misma transacción.
- Un pago en vuelo que Mercado Pago registre después de la segunda búsqueda no lo ve la guardia. La conciliación lo
  hace visible en su transacción y, si ese carrito o pedido queda con dos transacciones cobradas, lo marca para
  revisión humana (ver «Dos transacciones cobradas», B-3071).
- Reiniciar la MISMA transacción crea otra preferencia sin vencer la suya (la actual no es candidata).
- La fase 1 consulta como mucho 5 candidatas y la fase 2 vence como mucho 5 preferencias; no se vencen las de más de
  35 min (se dan por vencidas por edad). Si la búsqueda de Mercado Pago tarda en indexar un pago, no lo ve.
- Entre pasarelas no cambia nada (arriba).

**Checklist previo al encendido (sandbox):**

| Prueba | Qué se espera |
|---|---|
| `PUT` con `expiration_date_to` = ahora − 60 s sobre una preferencia vigente e intentar pagarla (checkout nuevo y ya abierto) | No admite el pago |
| `PUT` sobre una preferencia ya vencida | 2xx, o 4xx con un `GET` cuyo `expiration_date_to` ya pasó |
| Repetir la misma `X-Idempotency-Key` con otro `expiration_date_to` | No falla de forma que bloquee el reintento del comprador |

Además, antes de encender: tener el vigilante de «revisión humana» para app-mercadopago (el de
`scripts/railway-seguro/revision_humana_wompi.py` solo lee los logs de app-wompi; sin él, el aviso de doble cobro y
los demás nadie los lee).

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

## Reembolso, anulación y conciliación (parte 5, B-2822)

Código: `src/webhooks/transaction-refund.ts`, `transaction-cancel.ts`, `src/lib/medio-reembolsable.ts`,
`src/lib/referencia-reembolso.ts`, `src/lib/conciliacion.ts`, `src/lib/conciliacion-periodica.ts` y el cableado en
`src/webhooks/sincronos.ts` (`conciliacionMercadoPago`) e `src/index.ts`. Todo detrás de `MERCADOPAGO_ACTIVA=true`:
apagada, reembolso y anulación responden la respuesta fija «no disponible» de la parte 1 y no se arma ningún
temporizador. Las suscripciones de reembolso y anulación piden ahora `action { amount currency }` (como la de proceso)
e `idempotencyKey` (Saleor ≥ 3.23; el manifiesto exige `>=3.23.0`).

**Clave de idempotencia (revisión de seguridad, H1).** Saleor reenvía un webhook síncrono hasta 5 veces ante un 5xx
(`saleor/webhook/transport/synchronous/transport.py`), y un UUID propio por petición convertía cada reintento en otro
reembolso. El evento de Saleor 3.23 trae `idempotencyKey: String!` («los reintentos de entrega llevan la misma clave;
pedir la acción otra vez es una petición nueva con otra clave», `schema.graphql`). Se usa en `X-Idempotency-Key`
(`reembolso-<clave>`, `vencer-<clave>`, `cancelacion-<clave>-<pago>`), validada con `^[A-Za-z0-9_-]{8,128}$`
(`lib/clave-idempotencia.ts`). Si no viene o no cumple, NO se fabrica una: `REFUND_FAILURE`/`CANCEL_FAILURE` «Saleor
no envió una clave de idempotencia válida» sin llamar a MP.

### `TRANSACTION_REFUND_REQUESTED`

**Qué pago se reembolsa.** Si el `pspReference` de la transacción es un id de pago (lo deja `transaction-process`),
ese. Si es la preferencia: `transactionEventReport` **no** cambia el psp de una transacción que ya lo tiene
(verificado en el fork, `transaction_event_report.py`: solo lo fija si estaba vacío), así que un cobro llegado por
notificación (parte 4) o por la conciliación deja la preferencia. Entonces se busca por `external_reference` (tope de
4 s): un único `approved` → ese pago; ninguno → `REFUND_FAILURE` «no hay pago aprobado»; varios → `REFUND_FAILURE` +
revisión humana (no se adivina cuál); la búsqueda falla → `REFUND_FAILURE` «no se pudo identificar el pago… reintente».
En todos esos casos no se crea nada.

1. Moneda ≠ COP o importe con decimales reales → `REFUND_FAILURE` sin red.
2. Con un id de pago en el psp: consulta previa `GET /v1/payments/{id}` con tope propio de 4 s (como wompi, B-2686).
   Si falla (timeout, red, 5xx, sin importe legible) → `REFUND_FAILURE` «no se pudo verificar el pago en Mercado
   Pago; no se movió dinero, reintente» (revisión de seguridad, M2: antes se reembolsaba sin comprobar a quién
   pertenecía el pago). Si responde: pago de otra referencia → `REFUND_FAILURE` + revisión humana; no `approved` →
   `REFUND_FAILURE`; medio sin reembolso por API → `REFUND_FAILURE` con el motivo (abajo); importe mayor que
   `transaction_amount − transaction_amount_refunded` → repetición del POST (abajo). Salvo esa repetición, nada de eso
   llama a crear.
3. Si la consulta agotó el plazo global → `REFUND_FAILURE` «no hubo tiempo» (nada se creó; el operador reintenta).
4. `POST /v1/payments/{id}/refunds` con `X-Idempotency-Key` = `reembolso-<idempotencyKey de Saleor>` (dos parciales
   del mismo importe son peticiones distintas y traen claves distintas). **Total** (cuerpo vacío) solo si la consulta confirmó que el
   importe es exactamente el del pago y no hay nada reembolsado; si no, `amount` en pesos enteros.

| Respuesta de MP | A Saleor |
|---|---|
| reembolso `approved` | `REFUND_SUCCESS`, `pspReference` = id del reembolso |
| `rejected` / `cancelled` | `REFUND_FAILURE` con su `pspReference` |
| otro estado (`in_process`, `authorized`, no documentado) | asíncrona: solo `pspReference` (queda `REFUND_REQUEST`) |
| 4xx (salvo 408/429) | `REFUND_FAILURE` «Mercado Pago rechazó el reembolso» |
| timeout, red, 5xx, 408/429, cuerpo sin la forma documentada | asíncrona con `<pago>:reembolso-sin-id:<clave>` |

**Reintento de Saleor tras un reembolso ya creado (B-2846).** Si el reembolso se creó y quedó `approved` pero la
respuesta a Saleor se perdió (5xx, corte), Saleor reintenta con la MISMA `idempotencyKey`, y la consulta previa ya ve
el pago `refunded` o sin saldo. Responder ahí `REFUND_FAILURE` sin preguntar dejaba en Saleor un fallo final con el
dinero devuelto. Ahora, en esos tres rechazos —pago `refunded`; psp de preferencia cuyo **único** pago de la referencia
está `refunded` (con varios, `REFUND_FAILURE` sin POST); importe mayor que el saldo— y **siempre después** de comprobar
que el pago es de esta transacción (un pago ajeno sigue en `REFUND_FAILURE` sin POST), se consultan los reembolsos
del pago (`GET /v1/payments/{id}/refunds`, tope de 4 s). **Solo si existe uno de EXACTAMENTE el importe pedido** que no
esté `rejected`/`cancelled` —la huella del POST original— se repite el `POST /v1/payments/{id}/refunds` con la misma
`X-Idempotency-Key` y el importe de Saleor (revisión de seguridad, MEDIUM: una petición nueva del operador que excede
el saldo no se manda a ciegas, por si MP la recortara al saldo y saliera dinero de más). Sin ese reembolso, o si la
consulta falla o agota el plazo, `REFUND_FAILURE` con el rechazo original y sin POST (lado seguro: el operador
reintenta). Con la huella, decide Mercado Pago:

| Respuesta de MP a la repetición | A Saleor |
|---|---|
| devuelve el reembolso (repetición idempotente) | como el camino normal: `approved` → `REFUND_SUCCESS` con su id, etc. |
| devuelve un reembolso de **otro** importe, o sin importe numérico | `REFUND_FAILURE` con el rechazo original + revisión humana (no se adopta) |
| 4xx (salvo 408/429) | `REFUND_FAILURE` con el mensaje del rechazo original (fallo cierto) |
| timeout, red, 5xx, 408/429 | asíncrona con `<pago>:reembolso-sin-id:<clave>` (la conciliación lo casa) |

El cuerpo de la repetición es vacío (total) solo si lo pedido es el cobro entero y MP lo da por devuelto del todo;
con un saldo parcial ya devuelto va siempre `amount`, porque un POST total devolvería el **resto** y Saleor anotaría el
pedido entero. **`[NV]`, pendiente de probar en sandbox:** que MP rechace con 4xx un reembolso mayor que el saldo y que
repetir un POST con la misma `X-Idempotency-Key` devuelva el MISMO reembolso (mismo id); la doc dice que la clave
evita duplicados, no qué responde. Si respondiera 4xx, el resultado es el de antes (fallo falso, sin dinero de más).

**Plazo agotado en la consulta previa (LOW, se mantiene).** Si las consultas previas (pago, búsqueda o reembolsos)
agotan el plazo global, la respuesta sigue siendo `REFUND_FAILURE` (en un reintento, con el rechazo original) sin
crear nada: es un fallo cierto, porque nada se pidió a MP en esa entrega. En un reintento real de Saleor eso deja el
fallo falso de antes de B-2846; es poco probable (cada consulta tiene tope de 4 s) y el operador lo ve en el pedido.

El último caso es el B-1071/B-1077 de wompi: el reembolso pudo crearse, y `REFUND_FAILURE` es final en Saleor e
invita a reembolsar dos veces. La referencia es única por petición (Saleor guarda un solo request por psp), lleva el
id del pago (lo que consulta la conciliación) y la clave de Saleor enviada (rastreable en soporte).

**Doble cobro aprobado sin camino de reembolso desde Saleor (revisión de seguridad, L1).** Si el comprador pagó dos
veces la misma preferencia, la notificación y la conciliación reportan el segundo cobro con `log.fatal` de revisión
humana, pero el `pspReference` de la transacción sigue siendo la preferencia y la búsqueda devuelve dos `approved`:
el reembolso responde `REFUND_FAILURE` «varios pagos» (nunca adivina cuál). El segundo cobro se devuelve a mano desde
el panel de Mercado Pago y se registra en el pedido; la alerta fatal es la señal para hacerlo.

**Medios no reembolsables por API (patrón B-2686).** `ticket` (efectivo), `bank_transfer` (PSE) y `atm` →
`REFUND_FAILURE` «Mercado Pago no reembolsa por API los pagos en … Devuelve el dinero al comprador por transferencia y
regístralo en el pedido como devolución manual», sin pedir nada. **`[NV]`**: la documentación oficial NO lista medios
sin reembolso; la guía de Checkout Pro solo dice que la tarjeta de crédito se devuelve al extracto y «los demás medios,
a la cuenta del pagador», y un comprador de efectivo o PSE no tiene por qué tener cuenta. La lista sale del plan de
B-430; solo se aplica con evidencia positiva (un `payment_type_id` ausente o nuevo se intenta). Lo confirma B-2824.

### `TRANSACTION_CANCELATION_REQUESTED`

Busca los pagos por `external_reference` (el `pspReference` puede seguir siendo la preferencia) y anula con
`PUT /v1/payments/{id}` `{"status":"cancelled"}` **solo** los `pending`/`in_process` (ruling de Fable sobre la
contradicción de la doc), con `X-Idempotency-Key: cancelacion-<clave de Saleor>-<id>` (`[NV]` que MP la respete aquí).

**Antes de anular se vence la preferencia (revisión de seguridad, M1):** `PUT /checkout/preferences/{psp}` con
`expires: true` y `expiration_date_to` = el `date_created` del pago más antiguo de la referencia (ya pasado; `ahora`
si ningún pago lo trae) (`X-Idempotency-Key: vencer-<clave>`). Esa fecha es estable entre reintentos de Saleor, así
que la misma clave lleva siempre el mismo cuerpo (B-2846; antes cambiaba con `ahora`).

**Si la preferencia ya venció no se manda el PUT (B-2846).** MP puede rechazar con 4xx el PUT sobre una preferencia
vencida y la anulación quedaba siempre en `CANCEL_FAILURE` (típico: un pago en efectivo pendiente días). El payload del
evento solo trae `id` y `pspReference` (ampliar la subscription exige reinstalar, B-406), así que el vencimiento se
acota con lo que la anulación ya tiene: la preferencia se crea antes que cualquier pago suyo, luego vence a más tardar
en `date_created` del primer pago + 30 min (`EXPIRACION_PREFERENCIA_MS`). Si eso + 5 min de holgura de reloj
(`HOLGURA_RELOJ_MS`) ya pasó, se salta el PUT (y no hace falta que el psp tenga forma de preferencia). Es condición
suficiente, no exacta: si el primer pago llegó tarde, la preferencia puede llevar hasta 30 min vencida sin notarse y
se manda el PUT como antes (si MP lo rechaza, `CANCEL_FAILURE`; un reintento posterior ya lo salta). Si el psp no tiene forma de
preferencia (vacío o id numérico de pago) o MP falla → `CANCEL_FAILURE` sin anular nada. `[NV]`: los dos campos están
documentados en REF`update-preference/put.md`, pero no que una preferencia vencida rechace un pago ya iniciado; por
eso un cobro aprobado sobre una transacción con `CANCEL_SUCCESS` (notificación o conciliación) se reporta igual —queda
visible y reembolsable— con `log.fatal` de revisión humana, nunca en silencio.

| Pagos | Respuesta |
|---|---|
| clave de Saleor ausente o inválida | `CANCEL_FAILURE` sin red |
| alguno `approved` | `CANCEL_FAILURE` «use un reembolso», sin PUT |
| ningún `pending`/`in_process` (incluido `authorized`) | `CANCEL_FAILURE` «no hay pago pendiente», sin PUT |
| preferencia ya vencida (primer pago + 30 min + 5 min) | sin PUT de la preferencia; sigue la anulación |
| no se pudo vencer la preferencia (aún vigente) | `CANCEL_FAILURE` «verifique y reintente», sin anular |
| todos los anulables quedan `cancelled` | `CANCEL_SUCCESS`, `pspReference` = id del primero |
| búsqueda o PUT fallan, o MP no lo deja `cancelled` | `CANCEL_FAILURE` «verifique y reintente» (+ revisión humana si fue parcial) |

`CANCEL_FAILURE` ante lo desconocido (a diferencia del reembolso): no mueve dinero, el pago sigue pendiente en MP y el
operador puede reintentar.

**`pspReference` de los `REFUND_FAILURE` / `CANCEL_FAILURE` sin nada creado en MP (B-2877, receta de B-2863 de
wompi).** Todos los fallos de reembolso y anulación, con la App encendida o apagada, llevan una referencia sintética
**única por solicitud**: `<psp de la transacción>:reembolso-fallido:<uuid>` o `…:anulacion-fallida:<uuid>` (`sin-psp:…`
si no hay psp; `lib/referencia-fallida.ts`). Saleor deduplica los eventos de una transacción por `pspReference` +
`type` (`payment/utils.py::deduplicate_event`): con el psp nulo, un segundo fallo con otro importe chocaba con el
anterior y el operador veía «already exists with different amount» en vez del motivo. Excepción: el `REFUND_FAILURE`
de un reembolso que MP sí creó y rechazó (`rejected`/`cancelled`) conserva el id real del reembolso. No es un id de MP:
no es numérica ni lleva `:reembolso-sin-id:`, así que la conciliación nunca la consulta (un request abierto con ella
cae en «psp con forma desconocida» → revisión humana) ni la casa con un reembolso. **`CHARGE_FAILURE` no la lleva**
(ni `TRANSACTION_CHARGE_REQUESTED` ni el inicio/proceso): la guardia de segundo cobro toma un `CHARGE_FAILURE` con
psp como fallo probado (`tieneResultadoFinal`) y dejaría de consultar MP por esa transacción; además MP nunca ofrece
`CHARGE` en `availableActions`.

### Conciliación periódica

**Decisión (calco de wompi, B-412):** un temporizador **en proceso** dentro de la App (`conciliacion-periodica.ts`),
sin servicio, cron ni ruta HTTP nuevos. Wompi ya resolvió así su conciliación periódica (decisión de Andrés del
2026-10-07 + ruling de Fable); aquí se omite su endpoint `POST /api/conciliacion/ejecutar` (menos superficie: se añade
si hace falta). Solo se arma con la App encendida, tras `listen`, cada `MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS`
(15 por defecto; `0` = apagada; un valor inválido usa 15 y avisa). Primera corrida a los 30 s; el siguiente tick se
arma al TERMINAR la corrida (nunca dos a la vez en el proceso); `unref()`. Sin `SALEOR_API_URL`/`SALEOR_APP_TOKEN` se
salta la corrida con un aviso. Con varias réplicas las corridas se duplican sin daño: Saleor deduplica
`transactionEventReport` (transacción + psp + tipo + importe). La conciliación nunca lanza.

Lee de Saleor (no de MP: la búsqueda de MP solo filtra por `external_reference`) las transacciones de los últimos 7 días
(un pago en efectivo queda pendiente días), 5 páginas de 50 como mucho, y procesa en serie hasta 20 por paso.

**Turnos (revisión de seguridad, M3).** Antes se tomaban siempre las 20 más nuevas y las viejas no llegaban nunca. Ahora
los cobros con la preferencia aún vigente (inicio + 30 min + margen) se cuentan como `vigentes` sin consultar a MP ni
gastar turno (un aprobado sin notificar se recupera en la primera corrida tras el vencimiento), y el orden es: las
nunca revisadas primero, luego las revisadas hace más; a igualdad, la más vieja. Una memoria en el proceso (creada en
`conciliacionMercadoPago`, se poda lo que ya no aparece) guarda el último turno y los avisos de revisión humana ya
emitidos: el mismo aviso en corridas siguientes baja a `warn` con `repetido: true` (`fatal` nunca se rebaja). Perderla
al reiniciar no cambia ninguna decisión. Una transacción cuyo id no da referencia se avisa con `warn` (L3). Solo
toca transacciones **creadas por esta App** (`createdBy.id` = `app.id`): con HANDLE_PAYMENTS se ven también las de
wompi.

**Paso 1 — cobros abiertos** (algún `CHARGE_ACTION_REQUIRED`, `chargedAmount` 0, sin `CHARGE_SUCCESS` ni
`CHARGE_FAILURE`). `GET /v1/payments/search?external_reference=…`:

| Pagos | Acción |
|---|---|
| `approved` con el importe pedido (`CHARGE_REQUEST` único) y COP | `CHARGE_SUCCESS`, psp = id del pago (notificación perdida); varios → el más reciente + revisión humana |
| `approved` con otro importe o moneda | revisión humana, nada |
| `pending` / `in_process` / `authorized` | nada (p. ej. efectivo sin pagar) |
| `in_mediation` / `charged_back` / `refunded` / desconocido, sin aprobado | revisión humana, nada |
| ninguno o solo `rejected`/`cancelled`, preferencia vencida | `CHARGE_FAILURE` «la preferencia venció sin un pago aprobado», psp = la preferencia (o `sin-cobro:<referencia>`) |
| ídem, aún vigente | nada |
| la búsqueda falla | nada (reintenta la próxima corrida); más de una página (`MercadoPagoBusquedaIncompleta`) → revisión humana |

«Vencida» = primer `CHARGE_ACTION_REQUIRED` (cuando se creó la preferencia con vigencia de 30 min) + 30 min de margen
(`MARGEN_CIERRE_MS`, cubre un pago en curso al vencer).

**Latencia de recuperación de un aprobado con la notificación perdida (B-2846, N3).** Como las preferencias vigentes
no se consultan (M3), un pago `approved` cuya notificación se perdió aparece en Saleor (`CHARGE_SUCCESS`) en la primera
corrida en que la transacción ya pasó inicio + 30 min de vigencia + 30 min de margen: entre ~60 y ~75 min después de
crear la preferencia con el intervalo por defecto (15 min; con otro intervalo, 60 min + un intervalo). Más tarde solo
si hay más de 20 candidatas vencidas por corrida (turnos) o MP/Saleor fallan en esa corrida. Mientras tanto el pedido
sigue sin cobrar en Saleor aunque el dinero ya esté en Mercado Pago. Es el cierre que el ruling de Fable dejó a la conciliación:
`rejected` no es final mientras la preferencia viva. El paso 1 también hace visible en Saleor un segundo pago aprobado
de otra transacción del mismo checkout (los «riesgos conocidos» de la guardia): queda como cobro reembolsable y, si la
otra también está cobrada, la corrida siguiente lo marca (abajo).

**Dos transacciones cobradas (B-3071).** Sobre el listado del paso 1, antes de consultar nada: las transacciones con
`chargedAmount` > 0 y algún `CHARGE_SUCCESS` se agrupan por pedido (`order.id`) o, si no hay, por carrito
(`checkout.id`); sin ninguno se ignoran. Dos o más en un grupo, al menos una de esta App (las de otra van con
`ajena: true`) → un `log.error` con «Revisión humana», ids, referencias e importes (ningún dato del pagador). No
reporta a Saleor, no llama a Mercado Pago ni reembolsa: una persona decide. Repetido en corridas siguientes baja a
`warn` con `repetido: true`; si una se reembolsa, deja de avisar. Contador: `doblesCobros`. Límites:

- Solo ve transacciones con un `CHARGE_ACTION_REQUIRED` dentro de la ventana de 7 días. No se detecta el doble cobro
  si la segunda transacción es de otra pasarela y no tuvo `CHARGE_ACTION_REQUIRED`, ni si la primera quedó fuera de la
  ventana.
- Un pago dividido legítimo (dos cobros parciales del mismo pedido) también se marca: lo descarta la persona que revisa.
- Con un reembolso parcial la transacción sigue con `chargedAmount` > 0: el aviso se repite.
- Tope de páginas del listado (5 de 50): lo que quede fuera no se ve.
- Solo deja un log: sin vigilante que lo lea no se entera nadie (ver el checklist previo al encendido).
- Un pago en efectivo pendiente aún no está cobrado: el grupo se marca cuando Saleor tenga su `CHARGE_SUCCESS`.

**Paso 2 — reembolsos pendientes** (`REFUND_REQUEST` sin `REFUND_SUCCESS`/`REFUND_FAILURE` con el mismo psp y
`refundPendingAmount` > 0). `GET /v1/payments/{pago}/refunds`:

- psp = id del reembolso: se busca en los reembolsos de los pagos cobrados (`CHARGE_SUCCESS`) de la transacción.
  `approved` → `REFUND_SUCCESS`; `rejected`/`cancelled` → `REFUND_FAILURE`; otro → espera (aviso de revisión pasada
  1 h); no aparece → revisión humana.
- psp = `<pago>:reembolso-sin-id:<clave>`: se casa con los reembolsos del pago que Saleor no conoce, del mismo importe
  y creados entre 2 min antes y plazo + 2 min después del request. Uno, dentro de esa ventana → su estado decide.
  Varios, uno sin fecha o **fuera** de la ventana (MP pudo procesarlo tarde), u otro sin-id del mismo importe
  **abierto o ya cerrado** (un sin-id cerrado pudo casarse con ese mismo reembolso, cuyo id real no queda en Saleor) →
  revisión humana (nunca se adivina). Sin reembolsos desconocidos del importe: dentro de 1 h (`MARGEN_REEMBOLSO_MS`)
  espera; pasada, si hay CUALQUIER reembolso desconocido de otro importe (o sin fecha) dentro de la ventana →
  revisión humana (M4: el importe registrado puede no ser el pedido); solo sin ninguno, `REFUND_FAILURE` «Mercado
  Pago no registró el reembolso» (no existe en MP y el operador puede volver a pedirlo). Un listado de reembolsos con forma inesperada (`[NV]`) va a revisión humana. A diferencia de wompi (que lo deja a revisión humana), aquí el listado de
  reembolsos del pago es la fuente directa; si su forma no es la esperada, el cliente lanza y no se cierra nada.

El cierre lleva el MISMO psp e importe que el request (si no, Saleor responde INCORRECT_DETAILS). Mensajes fijos;
logs con ids, estados documentados, importes y motivo, nunca el pago ni el reembolso crudos.

## Lo que sigue sin verificar

- `[NV]` Idempotencia de `X-Idempotency-Key` en preferencias y cancelación: no documentada ahí. Si MP la ignora al
  crear preferencias, un reintento crea una segunda preferencia con la misma `external_reference`: sus pagos
  aparecen igual en la búsqueda de `transaction-process`.
- `[NV]` (B-2824) Que MP acepte `atm` en `payment_methods.excluded_payment_types` en Colombia (no está en el enum de
  `payment_type_id` de la referencia CO) y que la exclusión oculte de verdad Efecty en el checkout.
- `[NV]` `date_of_expiration` en preferencias (vigencia de los pagos en efectivo): no documentado en crear preferencia;
  no se envía.
- `[NV]` Que MP acepte `external_reference` con la forma `saleor-<uuid>` y las `back_urls` con `=` en la ruta (el ID
  global de Saleor): cumple la regla documentada, pero nunca se ha enviado a la API real.
- `[NV]` Pesos enteros obligatorios en COP: no hay regla oficial (ver arriba).
- `[NV]` (parte 5) Medios sin reembolso por API (`ticket`, `bank_transfer`, `atm`): no documentado; ver arriba.
- `[NV]` (parte 5) Forma de `GET /v1/payments/{id}/refunds` (el ejemplo oficial muestra un objeto; se exige un array).
- `[NV]` (parte 5) Reintentos con la misma `X-Idempotency-Key` en reembolsos y su retención: no documentados.
- `[NV]` (parte 5, M1) Que `PUT /checkout/preferences/{id}` con `expiration_date_to` = ahora impida un pago ya
  iniciado sobre la preferencia, y que respete `X-Idempotency-Key` (no la lista).
- `[NV]` Comportamiento real de todo lo anterior contra la API: ninguna parte hace llamadas reales. Lo confirmará la
  cuenta de pruebas de Mercado Pago (B-2824, Andrés).
