# Estados de transacción de Wompi y su mapeo a Saleor

Fuente: https://docs.wompi.co/en/docs/colombia/ (estados de transacción). Mapeo implementado en
`src/webhooks/wompi-incoming.ts` (`WOMPI_TO_SALEOR`) y `src/webhooks/transaction-process.ts`
(`WOMPI_STATUS_MAP`).

| Estado Wompi | Significado | Evento Saleor (entrante) | Respuesta de `transaction-process` |
|---|---|---|---|
| `PENDING` | En curso (PSE/Nequi por confirmar) | sin mapeo: 200 + log `info` | `CHARGE_ACTION_REQUIRED` |
| `APPROVED` | Cobro aprobado | `CHARGE_SUCCESS` | `CHARGE_SUCCESS` |
| `DECLINED` | Rechazado por el medio de pago | `CHARGE_FAILURE` | `CHARGE_FAILURE` |
| `ERROR` | Error al procesar | `CHARGE_FAILURE` | `CHARGE_FAILURE` |
| `VOIDED` | Anulada tras aprobarse | `CHARGE_FAILURE` | `CHARGE_FAILURE` |
| *(la consulta falla: timeout, red, 5xx)* | Estado desconocido | — | `CHARGE_ACTION_REQUIRED` con `pspReference` (B-1057) |

## Por qué un fallo al consultar no es `CHARGE_FAILURE` (B-1057)

`CHARGE_FAILURE` es un evento **final** en Saleor: tras él, `transactionProcess` ya no vuelve a llamar a la
App. Si `getTransaction` lanza, el estado en Wompi es desconocido, no un rechazo; responder fallo dejaría la
transacción marcada como fallida aunque Wompi terminara aprobando. Se responde `CHARGE_ACTION_REQUIRED`
(como `PENDING`) y lo resuelven el siguiente `transactionProcess`, el webhook entrante o la conciliación
(`docs/conciliacion.md`). El texto del error va solo al log, nunca en el `message` hacia Saleor.
**Sin `pspReference` (B-2618).** Saleor solo llama a process sin `pspReference` tras un inicio ambiguo (initialize
respondió `CHARGE_ACTION_REQUIRED` sin psp). Antes se respondía `CHARGE_FAILURE` «Sin transacción activa»: final sin
prueba, el comprador podía pagar otra vez con la huérfana aún `PENDING` en Wompi. Ahora se busca con
`findTransactionsByReference(referenciaParaWompi(transaction.id))` (helper `buscarPorReferencia`,
`src/lib/buscar-por-referencia.ts`, el mismo de initialize) dentro del plazo global: una única coincidencia con importe
y moneda correctos responde según la tabla de arriba con su `pspReference` y `actions`; cero, varias, importe o moneda
distintos (este además `log.error` «requiere revisión humana»), fallo de Wompi o plazo agotado responden
`CHARGE_ACTION_REQUIRED` sin `pspReference`, `actions` vacío y `message` fijo. **Nunca** `CHARGE_FAILURE` sin prueba.
El mensaje no promete conciliación: lo resuelve el aviso de Wompi si la transacción existe, o la revisión.
**Huérfanas sin cobro (B-2804).** Si Wompi nunca creó la transacción, ni su aviso ni la conciliación Wompi→Saleor la
ven. La cierra la conciliación periódica en sentido Saleor→Wompi (`src/lib/conciliacion-huerfanas.ts`, detalle en
`docs/conciliacion.md` § «Huérfanas sin cobro») con `CHARGE_FAILURE`, `pspReference` sintético
`sin-cobro:<referenciaParaWompi(id)>` y `message` fijo «Wompi no registró ningún cobro para esta transacción»,
**solo con prueba, todas a la vez**: la creó esta App; ni ella ni ningún evento tiene `pspReference`; tiene algún
`CHARGE_ACTION_REQUIRED` y ningún `CHARGE_SUCCESS`; importes cobrado, autorizado y pendiente de cobro en 0; su evento
más reciente tiene al menos el TTL de la guardia (`ttlBloqueoMs()`); y `findTransactionsByReferenceEstricta` (llamado
directo, no `buscarPorReferencia`, que confunde vacío y fallo; lanza si no llega `data` array o llegan filas de otra
referencia) responde sin error y sin coincidencias para la referencia en sus dos formatos. Si Wompi falla no se cierra
(B-1061); si hay alguna coincidencia tampoco (varias o importe distinto: revisión humana).

## Por qué `VOIDED → CHARGE_FAILURE` (B-411)

Parece que debería ser `CANCEL_SUCCESS`, pero sería una **regresión**: dejaría la orden pagada tras un
void. Un `VOIDED` llega después de un `APPROVED` de la misma transacción de Wompi, es decir con el mismo
`pspReference`; el `CHARGE_FAILURE` posterior sobre ese `pspReference` revierte el `CHARGE_SUCCESS` previo.

Dependencia no obvia: el `pspReference` (id de la transacción en Wompi) debe coincidir entre ambos eventos.
Lo fija el test «secuencia APPROVED → VOIDED» en `src/webhooks/wompi-incoming.test.ts`.

> Pendiente de verificación humana: que Saleor (fork) revierta efectivamente el cobro con esa secuencia
> requiere un Saleor vivo; aquí solo se prueba el contrato del reporte (tipo + pspReference).

**Corolario (B-1916).** Un fallo tardío (`DECLINED`/`ERROR`) de OTRO `txn.id` de Wompi sobre la misma
`reference` se registra como un fallo aparte y **no revierte nada**: Saleor recalcula la transacción
agrupando los eventos por `psp_reference` (`transaction_item_calculations.py`), y ese fallo lleva su propio
`pspReference`, distinto del `CHARGE_SUCCESS` del intento aprobado. El historial del dashboard puede mostrar
ese fallo; es solo ruido. No se filtra a propósito: las alternativas (decidir fail-open o fail-closed según
las demás transacciones de la reference) no son deterministas y arriesgan dinero. Lo fija el test «fallo
tardío de otro intento con la misma reference» en `src/webhooks/wompi-incoming.test.ts`.

## Guardia de segundo cobro en `transaction-initialize` (B-2616)

Antes de crear una transacción en Wompi (tras validar CARD/PSE y antes del acceptance token),
`src/lib/guardia-segundo-cobro.ts` lee las transacciones del checkout en Saleor (`checkout.transactions`,
permiso `HANDLE_PAYMENTS`, timeout 4 s) y pregunta a Wompi por las propias que siguen abiertas. Saleor solo sabe lo
que se le reportó: **para las propias, la verdad es Wompi** (las de otra App, abajo). Solo aplica si `sourceObject.id` es un Checkout.

**Transacción actual de otra App (B-3068).** Primera comprobación: si la transacción que llega a iniciar existe en la
lista con `createdBy` de una App distinta de esta (clave de idempotencia reutilizada con otra pasarela), se rechaza
con «Este pago se inició con otro medio de pago» (`MENSAJE_TRANSACCION_AJENA`, copia literal en el storefront), sin
consultar Wompi, sin TTL ni condición de indicio de cobro, y con `warn` `decision: transaccion_ajena`. La respuesta
**no lleva `pspReference`, `data` ni `actions`**: un `CHARGE_FAILURE` con `pspReference` es final y liberaría el cobro
vivo de la otra pasarela. Fail-open: sin `appId`, autor nulo o usuario, transacción ausente o Saleor sin responder.

**Candidata:** otra transacción del checkout **de esta App** (`createdBy` frente a `app { id }`; sin autor
conocido, o si Saleor no devuelve `app`, no se descarta), creada hace menos del TTL y sin resultado final.

**Transacción viva de otra App (B-3060).** Antes de consultar nada, una transacción del checkout creada por otra App
(p. ej. Mercado Pago) rechaza el inicio con «Ya hay un pago en curso para este carrito» si cumple **todo**: no es la
actual; `createdBy` es una App distinta de esta (las de usuarios/staff se ignoran; si Saleor no devuelve `app` o
`createdBy`, vale el criterio de las propias); tiene indicio de cobro (abajo); Saleor no le conoce resultado final
(`CHARGE_SUCCESS`, o `CHARGE_FAILURE` con `pspReference`, también el sintético `sin-cobro:…`); y su `createdAt` es de
hace menos de **5 minutos** (`TTL_AJENA_MS`, fijo y sin variable de entorno, B-3061; no cuenta el último evento; una
fecha ilegible no bloquea). No se consulta la pasarela ajena ni Wompi; queda un `warn` con el id. Consecuencia: quien
abandona el pago en la otra pasarela sin que esta reporte un fallo con `pspReference` espera como mucho 5 min para
pagar con Wompi. A cambio, **el riesgo de doble cobro entre pasarelas empieza en el minuto 5**: la preferencia de
Mercado Pago sigue pagable 30 min. Entre los 5 y los 30 min se deja pasar y queda un `warn` con el id.

**Resultado final** (de las propias): `CHARGE_SUCCESS`, o `CHARGE_FAILURE` que traiga `pspReference`, **o que haya creado esta
App en una transacción sin ningún indicio de cobro**. Indicio es un `pspReference` en la transacción o en
cualquiera de sus eventos, o un evento `CHARGE_ACTION_REQUIRED` (la respuesta de estado desconocido, que va sin
`pspReference`). Wompi admite una sola transacción por `reference`, así que con indicio decide Wompi: cubre el
reintento con la misma clave de idempotencia (Saleor reutiliza la transacción, que ya tenía un rechazo) y el
antiguo «Sin transacción activa» de `transaction-process` tras un inicio ambiguo (desde B-2618 process ya no
responde `CHARGE_FAILURE` sin psp, pero los eventos de antes siguen en la base). El `CHARGE_FAILURE` sin autor ni
`pspReference` lo crea Saleor cuando no recibe respuesta («Failed to delivery request.»): el cobro puede
existir, así que sigue siendo candidata.

Se consultan como máximo las 5 candidatas más recientes, en paralelo, con un tope común de 4 s (y nunca más
que el plazo global): `getTransaction(pspReference)` o, sin él,
`findTransactionsByReference(referenciaParaWompi(id))`.

La consulta a Saleor usa `errorPolicy: 'all'`: un error en un campo anulable (`app`, `createdBy`) se registra
(`warn`) y se decide con lo recibido; si no llega la lista de transacciones cuenta como consulta fallida. Los
resolvers del fork no exigen permisos para `createdBy` (tampoco de otra app o de un usuario); la query se
valida contra el esquema con `SALEOR_SCHEMA_PATH=<schema.graphql> pnpm --filter @licona/app-wompi test`.

| Situación | Resultado |
|---|---|
| La transacción actual es de otra App (B-3068) | rechaza: «Este pago se inició con otro medio de pago», sin consultar Wompi |
| Transacción viva de otra App (B-3060) | rechaza: «Ya hay un pago en curso para este carrito», sin consultar Wompi |
| Sin candidatas (y sin lo anterior) | procede |
| Alguna candidata `PENDING` o `APPROVED` en Wompi (o con un estado desconocido) | rechaza: «Ya hay un pago en curso para este carrito» |
| Todas `DECLINED`, `ERROR` o `VOIDED` | procede |
| Sin rastro en Wompi (búsqueda por reference vacía, o 404 al consultar por id) | procede, salvo carrera |
| Carrera: sin rastro, creada hace menos de 30 s y más antigua que la actual (empate: menor id) | la actual cede: «Ya hay un pago en curso para este carrito» |
| Wompi no responde (o error HTTP distinto de ese 404, o se agota el tope) sobre alguna candidata y ninguna está viva | rechaza (fail-closed): «No se pudo comprobar un pago anterior; reintente» |
| Saleor no responde la consulta | procede (fail-open) con log `error` |
| Candidata más antigua que el TTL | no bloquea; log `warn` si tenía `pspReference` |
| `action.amount <= 0` (Saleor ya descontó lo cobrado) | rechaza antes de hablar con Wompi: «El carrito no tiene saldo por cobrar» |

**TTL (propias):** 30 minutos; `WOMPI_BLOQUEO_PENDIENTE_MIN` (entero positivo; inválido → 30). No aplica a las de otra
App, cuyo tope es de 5 min fijo (B-3061, arriba). El rechazo es
`CHARGE_FAILURE` sin `pspReference`, `data` ni `actions`: para esa transacción no se creó nada en Wompi, así
que no contradice el contrato B-1061.

**El mismo TTL cierra las huérfanas (B-2804).** Una transacción con `CHARGE_ACTION_REQUIRED` sin psp y sin rastro en
Wompi deja de bloquear al pasar el TTL; la conciliación la cierra entonces con `CHARGE_FAILURE` y psp sintético
`sin-cobro:…` (ver «Huérfanas sin cobro» arriba). Ese fallo trae `pspReference`, así que para la guardia es
**resultado final**: la transacción deja de ser candidata y de aparecer en el `warn` de vencidas. La edad del
cierre se mide desde el evento más reciente (no desde el `createdAt`), así que nunca se cierra antes de que la
guardia haya dejado de bloquearla.

**Límites conocidos** (la guardia no los cubre):

- Cobro pendiente de otra App con 5 min o más (p. ej. efectivo `pending` días en Mercado Pago, o una transacción
  reutilizada por un reintento cuyo `createdAt` es viejo): ya no bloquea y puede haber doble cobro.
- Dos inicios casi simultáneos en pasarelas distintas: ninguno tiene aún indicio de cobro en Saleor y ambos proceden.
- **Antes de encender Mercado Pago** hay que probar en real el cruce en ambos sentidos (iniciar en una pasarela e
  intentar en la otra, y al revés), incluido el rechazo de tarjeta (siguiente punto).
- **Un rechazo de tarjeta en Mercado Pago bloquea el paso a Wompi** hasta 5 min desde el `createdAt` de esa
  transacción: Mercado Pago lo reporta como `CHARGE_ACTION_REQUIRED`, no como fallo final.
- `transactionInitialize` con `amount` explícito sobre un checkout ya cobrado: Saleor usa ese importe y las
  transacciones cobradas no son candidatas. El storefront no envía `amount`.
- La edad (TTL y ventana de carrera) compara el reloj de la App con el `createdAt` de Saleor; un desfase entre
  ambos acorta o alarga las ventanas.
- Cambiar `WOMPI_REFERENCIA_CODIFICADA` con pagos en vuelo: las candidatas sin `pspReference` se buscan con
  la codificación actual y las creadas con la anterior no se encuentran.
- Reintento con la misma clave de idempotencia: la edad (TTL y ventana de carrera) cuenta desde el evento más
  antiguo con `pspReference` (el primer rastro del cobro en Wompi) o, si no hay ninguno, desde la creación de la
  transacción en Saleor (B-2802). NO se usa el último evento: el sondeo lo refrescaría y el TTL nunca vencería.
  Límite NO verificado: se supone que Saleor reutiliza el evento de petición con la misma clave, así que un
  reintento en vuelo no añade un evento con `pspReference` nuevo y mientras dura la transacción solo muestra el
  rechazo anterior; ese caso no se corrige aquí.
- Más de 5 transacciones abiertas: solo se consultan las 5 más recientes.

## Contrato transversal: «estado desconocido ≠ rechazo» (B-1061)

Ningún handler síncrono `transaction-*` puede convertir un fallo de transporte hacia Wompi (`AbortError`,
`TimeoutError`, `TypeError: fetch failed`, 5xx) en un resultado **final** de fallo (`*_FAILURE`) cuando la
transacción o el reembolso pudo haberse creado ya en Wompi: el estado es desconocido, no un rechazo, y Saleor
no vuelve a preguntar tras un evento final. Además, el `message` hacia Saleor **nunca** contiene el texto del
error (va solo al log). Un 4xx de Wompi sí es un rechazo cierto y sigue siendo `*_FAILURE`.

Lo vigila `src/webhooks/contrato-desconocido.test.ts`: una tabla handler × llamada que falla × tipo de fallo, y
una aserción que enumera los `transaction-*.ts` del directorio y falla si falta alguno en la tabla (al añadir un
handler hay que darlo de alta ahí).

Excepciones conocidas (el test exige que la violación **siga** ocurriendo; al arreglarla se pone rojo y hay que
quitar la entrada de `EXCEPCIONES`): ninguna.

Cumplen: `transaction-initialize` (B-1060, ver abajo), `transaction-process` (B-1057), `transaction-refund` (B-1071, ver abajo), `transaction-cancel` (B-1072, ver «Anulaciones») y `transaction-charge` (no llama a Wompi). `payment-gateway-initialize` no
es `transaction-*` y solo lee la llave pública, sin red.

## Inicio: fallo de transporte ≠ `CHARGE_FAILURE` (B-1060)

`CHARGE_FAILURE` es final en Saleor. En `transaction-initialize` hay dos fases: `token` (acceptance token; aún no
existe nada en Wompi) y `crear` (la transacción pudo crearse aunque la respuesta no llegue). Los mensajes hacia
Saleor son fijos; el texto del error va solo al log.

| Situación | Respuesta |
|---|---|
| Cualquier fallo al obtener el acceptance token (fase `token`) | `CHARGE_FAILURE`, `message` fijo («No se pudo iniciar el pago con Wompi») |
| Wompi devuelve 4xx al crear, excepto 408/429 y excepto el 422 de referencia duplicada (422 por otro campo, 400 token inválido...) | `CHARGE_FAILURE`, `message` fijo («Wompi rechazó la transacción») |
| Timeout/plazo, `fetch failed`, 5xx, 408/429 al crear | `CHARGE_ACTION_REQUIRED` sin `pspReference` ni `data`, `actions` vacío, `message` fijo («Estado en Wompi desconocido...»). Log `warn` si fue el plazo, `error` si no |

Esquema de Saleor (fork): en `TransactionSessionActionRequiredSchema` el `psp_reference` es **opcional**;
`CHARGE_REQUEST` lo exige (no sirve aquí) y `result` es obligatorio en la sesión (omitirlo acaba en evento fallido).
Por eso se usa `CHARGE_ACTION_REQUIRED` sin `pspReference`.

**Rescate:** la transacción huérfana se resuelve por `reference` (el id de transacción de Saleor): el webhook de
Wompi (`wompi-incoming.ts`) y la conciliación (`conciliacion.ts`) casan por `reference`, no por `pspReference`.

**Storefront:** con `CHARGE_ACTION_REQUIRED` sin `redirectUrl`, `pago.vue` muestra INCOMPLETE_RESPONSE y conserva
la `idempotencyKey`.

**Reintento tras un inicio ambiguo (B-1095):** el comprador reintenta con la misma `idempotencyKey`, Saleor
redespacha con la misma `reference` y, si la huérfana existe, Wompi responde
`422 {"error":{"type":"INPUT_VALIDATION_ERROR","messages":{"reference":["La referencia ya ha sido usada"]}}}`
(forma medida en sandbox el 2026-10-09). Se reconoce por status 422 **y** la clave `messages.reference`
(`esReferenciaDuplicada`, `wompi-error.ts`; `WompiHttpError.cuerpo` guarda el cuerpo): un 422 por otro campo sigue
siendo `CHARGE_FAILURE`. En ese caso (y también ante un estado desconocido que deje plazo, p. ej. `fetch failed`
rápido) se busca la transacción con `findTransactionsByReference` y se responde con su estado:

| Búsqueda | Respuesta |
|---|---|
| Una coincidencia exacta `APPROVED` / `PENDING` (estado desconocido de Wompi: como `PENDING`) | `CHARGE_SUCCESS` (+`REFUND`) / `CHARGE_ACTION_REQUIRED`, con su `pspReference` y `data { redirectUrl?, wompiTransactionId }` en ambos casos: `redirectUrl` es la `/checkout/orden/<id>` que se mandó al crear (salvo PSE/Bancolombia `PENDING`, ver abajo), y `pago.vue` la necesita también con `CHARGE_SUCCESS` (sin ella muestra INCOMPLETE_RESPONSE a un comprador que ya pagó) |
| Una coincidencia exacta `DECLINED` / `ERROR` / `VOIDED` | `CHARGE_FAILURE` con su `pspReference`: el estado es cierto (Wompi no admite reutilizar la referencia) |
| 0 coincidencias, varias, importe o moneda distintos del request, error de red/5xx, o plazo agotado (no se busca) | `CHARGE_ACTION_REQUIRED` sin `pspReference` (el inicio ambiguo de siempre); **nunca** `CHARGE_FAILURE` |

**URL del banco en la transacción recuperada (B-2605).** En `PSE` y `BANCOLOMBIA_TRANSFER`, si la hallada está
`PENDING` y queda más de 1 s de plazo, se sondea `async_payment_url` igual que tras crear (mismo helper): con URL,
`redirectUrl` es la del banco; con estado final durante el sondeo, el `result` pasa a ser el de ese estado
(`CHARGE_FAILURE` sin `data`); sin URL, se degrada a `redirect_url` con `warn`. En ambos caminos el sondeo se acota a
`min(9 s, restante − 1,5 s)`.

**Cadena de plazos (B-2605):** esta App responde en ≤ 15 s (`PLAZO_WEBHOOK_SINCRONO_MS`) < Saleor espera 18 s < el
proxy de la tienda corta cada envío de `transactionInitialize` / `transactionProcess` a los 22 s (`TIMEOUT_SALEOR_PAGO_MS`, repo
storefront) < el navegador a los 30 s. `contrato-plazo.test.ts` (aquí) y `graphqlTimeout.test.ts` (storefront) lo vigilan.

**Avisos humanos (B-1090):** con 422 duplicado, que Wompi diga «ya existe» y la búsqueda no devuelva UNA transacción
es una contradicción: `log.error` con «revisión humana» y `detalleReferencia` (el texto de `messages.reference`, sin
datos del comprador). Igual si la transacción hallada tiene otro importe o moneda que el request (no se asocia). Un
estado desconocido sin coincidencias (no 422) NO lleva marcador: es el caso normal de una creación que no llegó.

**Contrato medido (sandbox, 2026-10-09):** `GET /transactions?reference=<ref>` FILTRA de verdad (existente -> 1 fila,
inexistente -> 0; sin `meta`). Aun así el cliente vuelve a filtrar por `reference` exacta y el handler exige UNA
sola coincidencia: nunca se fía de `data[0]` (con el filtro ignorado sería la transacción de otro comprador). Varias
coincidencias no deberían existir (Wompi exige referencia única); si pasaran, no se elige ninguna. La búsqueda usa la
señal del plazo global: tras un timeout no hay presupuesto y no se intenta.

## Anulaciones: fallo de red ≠ `CANCEL_FAILURE` (B-1072)

`CANCEL_FAILURE` es final en Saleor. En `transaction-cancel`:

| Situación | Respuesta |
|---|---|
| Sin `pspReference` en el payload | `CANCEL_FAILURE`, `message` fijo («Sin pspReference»), `pspReference` = `sin-psp:anulacion-fallida:<uuid>` (B-2877) |
| Wompi devuelve 4xx de validación (excepto 408/429) | `CANCEL_FAILURE`, `message` fijo («Wompi rechazó la solicitud de anulación»), `actions: ['REFUND']` (B-1089) y `pspReference` = `<pspReference de la transacción>:anulacion-fallida:<uuid>` (B-2877) |
| Timeout, `fetch failed`, 5xx, 408/429 | sin `result`, `pspReference` = el de la transacción (respuesta asíncrona: deja `CANCEL_REQUEST`, no final) |
| `CANCEL_REQUEST` que quedó pendiente → lo cierra la conciliación (B-1083) | Wompi `VOIDED` → `CANCEL_SUCCESS`; `APPROVED` pasado el margen (`MARGEN_ANULACION_PENDIENTE_MIN`, 60 min desde el request) → `CANCEL_FAILURE` con `message` fijo («La anulación no se aplicó en Wompi (sigue APPROVED pasado el margen)»); `APPROVED` dentro del margen → se espera; cualquier otro estado → no se decide, `log.error` y revisión humana. Se reporta con el mismo `pspReference` e importe del request. Tras `CANCEL_FAILURE` se declara `availableActions: ['REFUND']` (B-1089): el panel ofrece Reembolsar sin recargar |

La anulación pudo aplicarse en Wompi, por eso el estado desconocido no se cierra como fallido. Se concilia
(`docs/conciliacion.md` → «Solicitudes pendientes»). El texto del error va solo al log.

**`pspReference` de los `CANCEL_FAILURE` síncronos (B-2877).** Misma receta que los `REFUND_FAILURE` sin reembolso
(B-2863, abajo): referencia sintética **única por solicitud**, `<psp de la transacción>:anulacion-fallida:<uuid>`
(`sin-psp:…` si no hay psp; `referenciaAnulacionFallida` en `src/lib/referencia-reembolso.ts`). Sin psp, Saleor
deduplica por `pspReference` + `type` y un segundo `CANCEL_FAILURE` con otro importe chocaba con el anterior («already
exists with different amount»). **No se usa el psp real de la transacción**: dos fallos con importes distintos
chocarían igual entre sí, y además el `CANCEL_REQUEST` que Saleor actualiza con ese psp quedaría cerrado por un
`CANCEL_FAILURE` anterior del mismo psp. No es un id de Wompi: la conciliación de anulaciones nunca lo consulta
(`esReferenciaFallida`); un request abierto con él queda sin decidir (`REFERENCIA_FALLIDA`). Efecto colateral aceptado
(igual que en B-2863): en una transacción sin psp, ese evento con psp cuenta como «indicio de cobro» para la guardia
de segundo cobro y la excluye de las huérfanas — ambos en el sentido conservador (revisar antes que cerrar).

## Reembolsos: fallo de red ≠ `REFUND_FAILURE` (B-1071)

`REFUND_FAILURE` es final en Saleor. En `transaction-refund`:

| Situación | Respuesta |
|---|---|
| El payload llega sin `pspReference` | `REFUND_FAILURE` («Sin pspReference»), `pspReference` = `sin-psp:reembolso-fallido:<uuid>` (B-2863) |
| La consulta previa demuestra que el medio no admite reembolso por API (B-2686) | `REFUND_FAILURE` con motivo, `pspReference` = `<pspReference de la transacción>:reembolso-fallido:<uuid>` (B-2863) y sin llamar a `/refunds` (ver «Medios no reembolsables y devolución manual») |
| Wompi devuelve 4xx de validación al crear (excepto 408/429) | `REFUND_FAILURE`; `message` traducido en los 422 conocidos, o «Wompi rechazó la solicitud de reembolso» (más el texto de Wompi si lo trae); `pspReference` = `<pspReference de la transacción>:reembolso-fallido:<uuid>` (B-2863) |
| Reembolso `DECLINED`/`ERROR`/`VOIDED`/`CANCELLED` | `REFUND_FAILURE` con `status_message` de Wompi |
| Timeout, `fetch failed`, 5xx, 408/429 al crear, o Wompi responde sin `id` | sin `result`, `pspReference` = `<pspReference de la transacción>:reembolso-sin-id:<uuid>` (único por petición) |
| Cualquier fallo al sondear `getRefund` tras crear | sin `result`, `pspReference` = id del reembolso |
| `PENDING` tras el sondeo | sin `result`, `pspReference` = id del reembolso |

**`pspReference` de los fallos sin reembolso en Wompi (B-2863).** Los tres `REFUND_FAILURE` que no crean nada en
Wompi (sin `pspReference`, medio no reembolsable, rechazo al crear) llevan una referencia sintética **única por
solicitud**: `<psp de la transacción>:reembolso-fallido:<uuid>` (`sin-psp:…` si no hay psp;
`src/lib/referencia-reembolso.ts`). Saleor deduplica los eventos de una transacción por `pspReference` + `type`
(`payment/utils.py::deduplicate_event`): con el psp nulo, un segundo fallo con **otro importe** chocaba con el
anterior y el operador veía «The transaction with provided `pspReference` and `type` already exists with different
amount» en vez del motivo (medido en producción el 2026-12-03: fallos previos de $10.000 y $19.000, intento de
$1.000). Saleor copia ese psp al `REFUND_REQUEST`, que queda cerrado por el `REFUND_FAILURE` del mismo psp. No es un
id de Wompi: la conciliación nunca lo consulta ni lo cuenta como reembolso conocido (`esReferenciaFallida`); si un
request con ese psp apareciera abierto, queda sin decidir (`REFERENCIA_FALLIDA`) para revisión humana.

**Cuerpo del `POST /refunds` — «V2» de Wompi (B-2856).** Desde el 2026-12-01 el sandbox rechaza con
`422 {"error":{"type":"UNPROCESSABLE","reason":"V1 refund API is not supported in sandbox…"}}` el cuerpo
`{transaction_id, amount_in_cents}`; el mismo endpoint acepta (201) el cuerpo con la clave `references`. Se envía
SIEMPRE, en sandbox y producción y sin variable de entorno, `references: [<etiqueta>]` con un único elemento
(`src/lib/etiqueta-reembolso.ts`): el id de Saleor de la transacción (el payload de `TRANSACTION_REFUND_REQUESTED` no
trae el de la solicitud), saneado a `[A-Za-z0-9_-]` y recortado a sus **últimos** 40 caracteres (los ids globales de
Saleor comparten el prefijo); si queda vacío, el `transaction_id` de Wompi saneado y, en último caso,
`saleor-refund`. Es solo una etiqueta: no es idempotencia, nunca lleva datos personales, nunca es `[]` y nunca
lanza. En sandbox la respuesta llega ya `APPROVED` (o `DECLINED` con `test_scenario`) y no se sondea; en
producción la doc la da en `PENDING` y se sondea como siempre. `GET /refunds/{id}` y los `refunds[]` embebidos no
cambian (la conciliación sigue igual). Un 422 en producción sigue siendo `REFUND_FAILURE` con el texto de Wompi
(B-2524), sin reintento.

Saleor (`saleor/webhook/response_schemas/transaction.py`, `payment/utils.py::_validate_transaction_action_data`)
no admite `REFUND_REQUEST` como `result` síncrono: los valores válidos son `REFUND_SUCCESS` y `REFUND_FAILURE`;
un `result` ausente + `pspReference` (obligatorio) se trata como respuesta asíncrona y deja el evento
`REFUND_REQUEST`, no final. Sin `pspReference` Saleor registraría un `REFUND_FAILURE`, por eso el timeout en la
creación (sin id de reembolso) usa una referencia única por petición. No se reutiliza la de la transacción: Saleor
guarda un único `request` por `pspReference` (`transaction_item_calculations.py`), así que dos reembolsos pendientes
con la misma referencia contarían como uno y `charged_value` quedaría mal. Ese caso **solo se concilia buscando en
Wompi los reembolsos de la transacción**: la referencia generada no casa con ningún id real. El texto del error va solo al log.

### Plazo global de 15 s (B-1078)

`PLAZO_GLOBAL_MS` (alias en `src/lib/plazo.ts` de `PLAZO_WEBHOOK_SINCRONO_MS`) y el helper `crearPlazo()` viven en `@licona/webhook-utils` (B-1080). Aplica a **todos** los handlers síncronos que llaman a Wompi: `transaction-refund`, `transaction-initialize` (firma + token + crear, B-1060, misma señal para ambas llamadas), `transaction-process` y `transaction-cancel`. Un webhook síncrono nuevo debe llamar `crearPlazo()` en su primera línea; `src/webhooks/contrato-plazo.test.ts` (y su gemelo en `apps/envios`) lo exige para cada `syncEvents` del manifiesto y falla si falta uno, si algo se pasa de 15 s con la firma en su peor caso (5 s de JWKS), o si una excepción de su lista `EXCEPCIONES` ya se cumple.

**Firma lenta / JWKS en frío (B-1105).** Los 5 s de la descarga del JWKS no son nuestros: son el `timeoutDuration` por defecto de `jose` (`createRemoteJWKSet`, hasta el primer byte), y `packages/webhook-utils/src/jwks-timeout.test.ts` lo ata con un servidor JWKS mudo real (si una actualización de `jose` cambia el default, falla ahí). Pero el contrato **no depende** de ese tope: como el plazo arranca antes de verificar y las llamadas a Wompi solo disponen de lo que queda (`plazo.signal`), una firma de 12 s o 14,9 s sigue respondiendo en ≤15 s; el contrato lo prueba para cada handler, con un meta-test que detecta un plazo creado después de la firma. Solo una firma de más de 15 s rebasaría el plazo, y eso exigiría que `jose` no acotara la descarga.

Saleor espera 18 s la respuesta síncrona del webhook y, pasado ese tiempo, registra `REFUND_FAILURE`
(«Failed to delivery request.») aunque el reembolso ya exista en Wompi. Cada llamada a Wompi tiene su propio timeout
de 15 s (`TIMEOUT_WOMPI_MS`), así que crear + esperar + sondear podía sumar más de 18 s. `transaction-refund` fija un
plazo global `PLAZO_GLOBAL_MS` = 15 000 ms (margen de ~3 s) que **cuenta desde la llegada de la petición** (incluye la verificación de la firma, cuya descarga del JWKS puede tardar hasta 5 s) con una única `AbortSignal` que se pasa a
`refundTransaction` y `getRefund` (el cliente la combina con su timeout propio: gana el que venza primero):

- Plazo agotado **durante la creación**: sin `result`, `pspReference` sin-id (camino no final de B-1071), nunca `REFUND_FAILURE`.
- Plazo agotado **después de crear** (sondeo colgado): sin `result`, `pspReference` = id del reembolso.
- Plazo ya agotado por la verificación **antes de crear**: no se llama a Wompi (aún no hay nada creado); sin `result` y `pspReference` sin-id.
- Si tras crear quedan ≤ 1,5 s de plazo, se omiten la espera y el sondeo y se responde no final con el id conocido.

**Cierre por conciliación (B-1077):** un `REFUND_REQUEST` que quedó pendiente lo cierra la conciliación con
`GET /refunds/{pspReference}` (`politicaReembolsos`, margen `MARGEN_REEMBOLSO_PENDIENTE_MIN` = 60 min desde el request):

| Estado del reembolso en Wompi | Resultado |
|---|---|
| `APPROVED` | `REFUND_SUCCESS`, `message` fijo «Wompi: reembolso confirmado (APPROVED)» |
| `DECLINED` / `ERROR` / `VOIDED` / `CANCELLED` | `REFUND_FAILURE`, `message` fijo «Wompi no aprobó el reembolso (ESTADO)» (nunca el `status_message` de Wompi, B-1061) |
| `PENDING` dentro del margen | se espera |
| `PENDING` vencido, otro estado o `404` | no se decide: `log.error` y revisión humana (un `PENDING` puede aprobarse después; no se cierra como fallo) |

Se reporta con el mismo `pspReference` e importe del request; si el importe de Wompi difiere, `warn`.

**Caso sin id (B-1097):** si el request lleva `pspReference` `<psp>:reembolso-sin-id:<uuid>` (no se llegó a conocer
el id del reembolso), la conciliación lo casa contra `refunds[]` de `GET /transactions/{psp}` por importe y fecha,
excluyendo por `created_at` exacto los reembolsos ya conocidos. Wompi NO tiene endpoint de listado de reembolsos
(confirmado en sandbox el 2026-10-09; `GET /refunds?transaction_id=…` y variantes dan 404) y el embebido no trae `id`.
Un único candidato se decide con la misma tabla que el caso con id (mensaje con «casado por importe y fecha, sin id»);
0 candidatos vencidos, varios candidatos, dos requests sin-id del mismo importe o un conocido no consultable quedan en
`log.error` para revisión humana, nunca como fallo. Reglas completas (ruling de Fable) en `conciliacion.md`.

## Medios no reembolsables y devolución manual (B-2686)

Wompi confirmó por soporte (caso 702256, 2026-11-27) que **los reembolsos por API aplican solo a tarjeta de
crédito**; en PSE, Nequi y Botón Bancolombia la devolución se gestiona entre comercio y comprador. Antes de
`POST /v1/refunds`, `transaction-refund` consulta `GET /v1/transactions/{psp}` (tope propio de 4 s, dentro del plazo
global) y **bloquea solo con evidencia positiva** (`lib/medio-reembolsable.ts`):

| Respuesta de la consulta | Qué hace la App |
|---|---|
| `payment_method_type` textual distinto de `CARD` (PSE, NEQUI, BANCOLOMBIA_*, otro) | No llama a `/refunds`: `REFUND_FAILURE` |
| `CARD` con `payment_method.extra.card_type` = `DEBIT` (sin distinguir mayúsculas) | No llama a `/refunds`: `REFUND_FAILURE` |
| `CARD` con `card_type` = `CREDIT`, liquidada o no (`disbursement`) | `POST /v1/refunds` |
| `CARD` sin `card_type` o con otro valor; sin `payment_method_type` textual; otro `id` | `POST /v1/refunds` |
| La consulta falla (timeout, 5xx, 404, forma rara) | `warn` y `POST /v1/refunds` |

`disbursement` nulo no bloquea ni reintenta en diferido: se loguea `desembolsada` y decide el texto de un 422 (ver «Mensajes al operador»). El log de la consulta lleva
únicamente `medio`, `tipoTarjeta` y `desembolsada` (B-1374). Si la consulta consume todo el plazo, se responde por
el camino no final de B-1071. El campo `card_type` no está verificado contra una respuesta real de crédito.

### Mensajes al operador

- Medio no reembolsable (`{medio}`: PSE, Nequi, Botón Bancolombia, QR Bancolombia, tarjeta débito; otro tipo,
  saneado a `[A-Z0-9_]`, máximo 30): «Wompi no reembolsa por API los pagos con {medio}: solo los de tarjeta de
  crédito. No se pidió nada a Wompi ni se movió dinero. Devuelve el dinero al comprador por transferencia y
  regístralo en el pedido como devolución manual.»
- 422 con `messages.transaction_id` («la transacción no está aprobada», B-3445). Wompi aún no tiene activas las
  devoluciones automáticas a tarjeta de crédito, así que este 422 ya no se presenta como «espera y reintenta»: el
  mensaje manda al operador al soporte de Wompi, liquidado o no (`disbursement` ya no cambia el texto; solo se
  loguea). `{psp}` es el `pspReference` del pago, saneado a `[A-Za-z0-9_-]` y máximo 64; sin él, «el id de
  transacción del pago».
  - Crédito confirmado: «Wompi aún no tiene activas las devoluciones automáticas a tarjeta de crédito: esta
    solicitud no movió dinero. Pide la devolución al soporte de Wompi con el id de transacción {psp} (WhatsApp
    +57 322 280 4391 o su formulario de soporte, días hábiles de 8 a.m. a 5 p.m.). El dinero llega hasta 15 días
    hábiles después de que Wompi confirme. Cuando confirme, regístrala en el pedido como devolución manual. Texto de
    Wompi: {motivo}»
  - Medio no confirmado como crédito (tarjeta sin `card_type`, consulta fallida, sin consulta): «Wompi rechazó el
    reembolso y esta solicitud no movió dinero. Si se pagó con tarjeta de crédito, Wompi aún no tiene activas las
    devoluciones automáticas: pide la devolución a su soporte con el id de transacción {psp} (WhatsApp +57 322 280
    4391 o su formulario, días hábiles de 8 a.m. a 5 p.m.; hasta 15 días hábiles) y regístrala luego en el pedido. Si
    fue con tarjeta débito, devuelve por transferencia; confírmalo antes en el panel de Wompi. Texto de Wompi: {motivo}»
  - Nunca aparecen «aunque ya está liquidado», «Reintenta» ni «3 días hábiles». La App sigue llamando a
    `/v1/refunds` (sin interruptor): si Wompi activa las devoluciones, el reembolso volverá a funcionar solo.
- 422 con `messages.amount_in_cents`: «Wompi rechazó el reembolso por el importe: supera lo que queda por reembolsar
  o ya hay un reembolso en curso para este pago. Esta solicitud no movió dinero. Antes de devolver a mano, revisa en
  el panel de Wompi si este pago ya tiene un reembolso. Texto de Wompi: {motivo}»
- Otros 4xx: «Wompi rechazó la solicitud de reembolso», seguido de `error.messages` o `error.reason` si vienen.

El 422 se clasifica por la clave de `messages`, nunca por el texto. `{motivo}` se acota a 200 caracteres y el
mensaje completo a 512: si no cabe, se recorta solo la cola «Texto de Wompi», nunca la instrucción.

### Devolución por soporte de Wompi (B-3445)

**Cuándo aplica.** Solo pagos con **tarjeta de crédito**: Wompi aún no tiene activas las devoluciones automáticas,
así que al pulsar Refund la App recibe un rechazo y el mensaje te manda aquí. Débito, PSE, Nequi y Botón Bancolombia
siguen por transferencia al comprador (B-2686, ver abajo).

**Cómo se pide.**

1. Escribe al soporte de Wompi: WhatsApp +57 322 280 4391 o su formulario de soporte, en días hábiles de 8 a.m. a 5 p.m.
2. Datos que hay que enviar: el **id de transacción** (es el `pspReference` del pago en Saleor; el mensaje de rechazo
   ya lo trae), el **importe**, la **fecha de la compra** y el **nombre del comercio**.
3. Devoluciones parciales: **pendiente de preguntar en la primera solicitud real** si Wompi las acepta.
4. Plazo: el dinero llega **hasta 15 días hábiles** después de que Wompi confirme la devolución.
5. **No vuelvas a pulsar Refund en ese pedido** mientras tanto: cada intento deja un reembolso fallido en el historial.

**Consulta previa** (playground del Dashboard; sustituye `<nº>`):

```graphql
query {
  order(number: "<nº>") {
    number
    totalCharged { amount }
    totalRefunded { amount }
    transactions {
      id name pspReference
      chargedAmount { amount }
      refundedAmount { amount }
      refundPendingAmount { amount }
      events { type pspReference amount { amount } createdAt }
    }
  }
}
```

**Cuándo registrar.** Solo cuando Wompi **confirmó** la devolución y se cumplen las tres condiciones:

- ninguna transacción del pedido tiene un `pspReference` que empiece por `devolucion-manual-<nº>-` (si ya hay una,
  esa devolución ya está registrada);
- la transacción de Wompi no tiene ningún evento `REFUND_SUCCESS`;
- su `refundPendingAmount` es 0. Si es mayor que 0 hay una solicitud abierta: **no registres** y escala a quien
  mantiene la App.

**Después de registrar**, repite la consulta: `totalRefunded` debe ser el anterior más el importe devuelto y
`totalCharged` no debe cambiar. **La primera devolución real se revisa a mano.** Si Siigo avisa una segunda nota
crédito «por la diferencia» sin que haya habido otra devolución, es señal de doble conteo: detente y escala.

**Qué decirle al comprador:** que la devolución ya está pedida a su banco a través de Wompi y que el dinero llega hasta
15 días hábiles después de la confirmación de Wompi; que no tiene que hacer nada.

### Registrar una devolución manual

Es el flujo nativo de Saleor; la App no interviene. Un solo camino, el mismo para la devolución por soporte de Wompi
y para la transferencia directa.

Pasos previos obligatorios (Saleor no exige un `pspReference` único: ejecutar la mutación dos veces duplica el
reembolso contable):

1. Antes de registrar, revisar en el panel de Wompi que el pago no tenga ya un reembolso.
2. Antes de ejecutar la mutación, comprobar en el pedido (consulta de arriba) que no exista ya una transacción
   `devolucion-manual-<nº pedido>-…` (con cualquier fecha).

Cuando el dinero ya se devolvió (Wompi confirmó o se hizo la transferencia), un operador staff con el permiso
`HANDLE_PAYMENTS` ejecuta en el playground del Dashboard (sustituyendo los `<…>`; `<importe>` es un número sin
comillas; `<AAAAMMDD>` la fecha del registro, y si hay dos devoluciones el mismo día se añade `-2` al final del
`pspReference`):

```graphql
mutation {
  transactionCreate(
    id: "<ID global del pedido>"
    transaction: {
      name: "Devolución por soporte de Wompi"
      pspReference: "devolucion-manual-<nº pedido>-<AAAAMMDD>"
      amountRefunded: { amount: <importe>, currency: "COP" }
      availableActions: []
    }
    transactionEvent: {
      pspReference: "devolucion-manual-<nº pedido>-<AAAAMMDD>"
      message: "Devuelto por soporte de Wompi, confirmado el <fecha>. Pago original Wompi <psp>."
    }
  ) {
    transaction { id refundedAmount { amount } }
    errors { field code message }
  }
}
```

(Si la devolución fue por transferencia directa, el `name` y el `message` pueden decir «transferencia» en vez de
«soporte de Wompi»; el `pspReference` no cambia.)

Limitaciones:

- El pedido muestra «Reembolsado» en una **transacción aparte** y sigue figurando como cobrado en total.
  Andrés decidió el 2026-11-30 (B-2688) que se anote así y descartó descontarlo del cobro: no requiere desarrollo.
- La transacción de Wompi queda intacta (con el intento de reembolso fallido en su historial).
- La mutación se probó contra un Saleor en marcha el 2026-12-15, en el pedido nº 4.
- **No usar `transactionEventReport`**: (1) Saleor no lo permite a un usuario staff sobre una transacción de una App;
  (2) un `REFUND_SUCCESS` sobre la transacción de Wompi resta de lo cobrado (decisión B-2688), y si después llegara un
  `VOIDED` (`CHARGE_FAILURE`) el cobrado quedaría **negativo**.

## Webhook entrante: contraste con la API de Wompi y frescura (B-1900)

La firma del evento solo cubre lo que él mismo enumera en `signature.properties`. Por eso, antes de reportar a
Saleor, `wompi-incoming.ts` hace `GET /transactions/{id}` (llave privada) y exige que la transacción real
coincida con el evento en **id, reference, estado, importe y moneda COP** (`lib/contraste-wompi.ts`).

| Situación | Respuesta |
|---|---|
| Evento con `timestamp` fuera de la ventana (72 h hacia atrás, 10 min hacia delante) | 401 + `warn`, sin consultar a Wompi |
| La transacción real no coincide (o Wompi responde 404) | 401 + `fatal` si el evento era APPROVED, `warn` si no; sin datos de cliente |
| No se puede consultar a Wompi (red, timeout, 5xx, 429, 401/403 de la llave propia) | 500: Wompi reintenta; nunca se reporta sin contraste |

La ventana (`VENTANA_FRESCURA_EVENTO_MS`) es holgada sobre los reintentos de Wompi (~24 h); un evento legítimo más
viejo lo recupera la conciliación periódica. Un evento APPROVED cuyo estado real ya cambió (p. ej. a VOIDED) se
rechaza: el evento VOIDED posterior es el que informa a Saleor.

## Medio de pago en Saleor (B-2862)

La App informa a Saleor el medio de cada transacción para que el Dashboard lo muestre (p. ej. «Visa crédito ···4242»
o «PSE»). El mapeo es `lib/detalle-medio-pago.ts`, puro, sobre la transacción de Wompi (`payment_method_type` y
`payment_method.extra`):

| Wompi | Saleor (`paymentMethodDetails`) |
|---|---|
| `CARD` | `type: CARD`, `name` «<Marca> crédito/débito» (o «Tarjeta»), `brand`, `lastDigits` (`last_four`), `expMonth`, `expYear` (`"29"` → 2029) |
| `PSE`, `NEQUI`, `BANCOLOMBIA_TRANSFER`, `BANCOLOMBIA_QR`, `DAVIPLATA`… | `type: OTHER`, `name` legible («PSE», «Nequi», «Botón Bancolombia»…) |
| Otro valor | `type: OTHER`, `name` = el valor saneado (`[A-Z0-9_]`, 30 caracteres) |
| Sin `payment_method_type` ni `payment_method.type` | no se envía nada (la respuesta queda como antes) |

Dónde viaja:
- **Respuestas de sesión** (`transaction-initialize`, `transaction-process`, también la transacción localizada por
  `reference`): campo `paymentMethodDetails` (fork: `TransactionSessionBaseSchema` en
  `saleor/webhook/response_schemas/transaction.py`).
- **`transactionEventReport`** (webhook entrante, con la transacción REAL contrastada, y conciliación periódica): variable
  `paymentMethodDetails: PaymentMethodDetailsInput` (`{ card }` u `{ other }`). Saleor la aplica **también con
  `alreadyProcessed: true`** (`transaction_event_report.py`), así que cada pasada de la conciliación rellena el medio
  de las transacciones finales de su ventana (24 h por defecto, hasta 7 días con `WOMPI_CONCILIACION_VENTANA_MINUTOS`)
  sin crear eventos nuevos. Las anteriores a la ventana no se rellenan solas.

**Un dato fuera de esquema tumba todo**: en la sesión Saleor descarta la respuesta entera y en el reporte la
mutación falla con `INVALID` (un `CHARGE_SUCCESS` sin registrar). Por eso cada dato se valida contra los límites del
fork (`name` ≤ 256, `brand` ≤ 40, `lastDigits` 4 dígitos, `expMonth` 1–12, `expYear` 2000–9999) y lo que no cumple se
omite. Los contratos `TRANSACTION_PROCESS_SESSION__exito_tarjeta` / `__localizada_aprobada_pse` y
`contrato-variables/webhook_aprobada_tarjeta` / `conciliacion_aprobada_pse` fijan la forma.

**El proveedor («Wompi») no viaja**: ni la respuesta de sesión ni `transactionEventReport` aceptan el `name` de la
transacción; solo `transactionCreate`/`transactionUpdate` lo admiten, y la App no los usa.

**El vencimiento aún no está confirmado con respuestas reales (B-2874).** La compra real con tarjeta del 2026-12-03
quedó en Saleor con marca, últimos 4 y «Mastercard crédito», pero sin mes ni año: el mapeo (`exp_month`/`exp_year`,
`"06"`/`"29"`, 6/2029) es correcto, así que lo más probable es que la transacción de Wompi no los traiga en
`payment_method.extra`, o con otro nombre o forma. Para salir de dudas, el webhook entrante (no la conciliación, que lo
repetiría en cada pasada) registra un log `info` «Tarjeta sin vencimiento en la transacción de Wompi: solo nombres de
campos (B-2874)» cuando el medio es tarjeta y falta el mes o el año, con `referencia`, `clavesExtra` (nombres de las
claves de `extra`, ordenados, solo `[A-Za-z0-9_]{1,40}`, máximo 30) y la **forma** del valor crudo de `expMonth` /
`expYear` (`ausente`, `numero`, `texto:<n>`, `texto-no-numerico:<n>`, `otro`); nunca un valor
(`diagnosticoVencimiento` en `lib/detalle-medio-pago.ts`). Al verlo: si `clavesExtra` no trae `exp_month`/`exp_year`,
Wompi no lo manda — documentarlo aquí y dejar el campo vacío; si viene con otro nombre o forma, ajustar el mapeo con
su test.
