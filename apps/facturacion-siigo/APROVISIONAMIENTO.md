# Facturación electrónica (Siigo) — cómo ponerla en marcha

Guía para Andrés (B-2817, parte 5 de B-440). Dice qué hacer, en qué orden y por qué. Todo lo que toca
Railway, Siigo o el Dashboard lo haces tú; ninguna sesión ni el worker crean el servicio ni sus variables.

**Regla de oro:** la App nace **apagada** (`FACTURACION_ACTIVA=false`). Apagada no toca Siigo ni Saleor:
recibe el aviso de pedido pagado, responde «apagada» y nada más. Una factura electrónica no se puede
deshacer ante la DIAN (solo se anula con una nota crédito), así que en la duda: apagada.

---

## 1. Crear el servicio en Railway (tú)

En el proyecto `licona-store`, un servicio nuevo llamado **`app-facturacion`**:

| Ajuste | Valor |
|---|---|
| Fuente | GitHub `aclicona/licona-saleor-apps`, la misma rama que `app-envios` y `app-wompi` |
| Builder | Dockerfile, ruta `/apps/facturacion-siigo/Dockerfile` |
| Healthcheck | `/api/health`, 120 s (responde 200 aunque aún no tenga token: así puede arrancar para instalarse) |
| Dominio | generar el dominio público de Railway (Saleor tiene que poder llamarla) |
| Réplicas | **UNA**. Sin serverless (*sleep*), sin escalar a más réplicas |
| Solapamiento de despliegues (*overlap*) | **desactivado** (0 s) |

**Por qué una sola réplica y sin solapamiento.** Para no facturar dos veces el mismo pedido, la App lleva
la cuenta de «este pedido ya lo estoy facturando» en su propia memoria. Si hay dos copias vivas a la vez
—dos réplicas, o la vieja y la nueva durante un despliegue con solapamiento— cada una tiene su propia
memoria y, si Saleor reenvía el aviso justo en ese momento, las dos podrían facturar el mismo pedido.
Si el panel no deja poner el solapamiento en 0, el riesgo queda **aceptado por ti** y conviene anotarlo
en el backlog.

**No configures `DATABASE_URL_REPLICA` en la API de Saleor (el fork)** mientras exista esta App: la marca
de «ya facturado» vive en los datos del pedido, y una réplica de lectura rezagada podría decir «aún no
facturado» de un pedido que sí lo está → doble factura.

Este servicio **no está en la receta de Railway** (`scripts/plantilla-railway/plantilla.toml` del repo
raíz): declararlo allí sin que exista haría que `railway config plan` propusiera crearlo. Se añade a la
receta cuando el servicio ya exista (ver «Pendientes» al final).

## 2. Variables del servicio

La lista completa, con comentarios, está en [`.env.example`](.env.example). Resumen:

| Variable | Qué es | ¿Secreta? |
|---|---|---|
| `FACTURACION_ACTIVA` | Interruptor. Empieza en `false`. Solo el texto exacto `true` la enciende | no |
| `APP_URL` | Dirección pública de la App: `https://${{app-facturacion.RAILWAY_PUBLIC_DOMAIN}}` | no |
| `SALEOR_API_URL` | `https://${{saleor-api.RAILWAY_PUBLIC_DOMAIN}}/graphql/` | no |
| `SALEOR_APP_TOKEN` | Token de la App en Saleor (paso 3) | **sí** |
| `SIIGO_USERNAME` | Usuario de la API de Siigo | sensible |
| `SIIGO_ACCESS_KEY` | Llave de acceso de la API de Siigo | **sí** |
| `SIIGO_PARTNER_ID` | Identificador de la integración que exige Siigo | no |
| `SIIGO_API_URL` | Opcional; por defecto `https://api.siigo.com` | no |
| `SIIGO_DOCUMENTO_ID`, `SIIGO_VENDEDOR_ID`, `SIIGO_FORMA_PAGO_ID`, `SIIGO_IMPUESTO_IVA_ID` | Números del catálogo de tu cuenta de Siigo (paso 4) | no |
| `SIIGO_CODIGO_ENVIO` | Código del producto «envío» que crees en Siigo | no |
| `SIIGO_PRECIOS_INCLUYEN_IVA` | `true` o `false`; lo decides con tu contador (B-2818). No tiene valor por defecto a propósito | no |
| `SIIGO_ENVIAR_DIAN` | `false` hasta revisar la primera factura (paso 5) | no |
| `LOG_LEVEL` | Opcional; por defecto `info` | no |

`PORT` no se pone: la inyecta Railway. Las direcciones van siempre por referencia `${{...}}`, nunca
escritas a mano.

## 3. Instalar la App en Saleor — con la facturación APAGADA

1. Con `FACTURACION_ACTIVA=false` despliega el servicio y comprueba que `https://<dominio>/api/health`
   responde (dirá `"registered": false`: es normal, aún no tiene token).
2. Instala la App con **`scripts/seed/install_apps.py`** del repo raíz, como Wompi y Envíos, **no desde el
   Dashboard**. Motivo: al instalar, Saleor le entrega un token a la App, pero la App **lo descarta a
   propósito** (no lo guarda ni lo escribe en el log, para que no quede una credencial a la vista).
   `install_apps.py` borra ese token huérfano, acuña uno nuevo y te lo muestra **una sola vez** para que
   lo pegues en Railway. Antes hay que añadir la App al manifiesto de producción
   (`scripts/seed/manifests/prod.toml`, bloque `[[apps]]` con `identifier = "app.licona.facturacion-siigo"`,
   `manifest_url = "https://<dominio de app-facturacion>/api/manifest"`, `permissions = ["MANAGE_ORDERS"]`,
   `service = "app-facturacion"`), y correr con `--only app.licona.facturacion-siigo`. Necesita el worker
   de Celery de Saleor vivo y la App respondiendo: si la App no contesta, Saleor deshace la instalación.
3. Pega el token impreso en `SALEOR_APP_TOKEN` del servicio y despliega. `/api/health` debe decir
   `"registered": true`.

**Por qué este orden.** Encendida (`FACTURACION_ACTIVA=true`), la App comprueba al arrancar que tiene
**toda** la configuración; si falta cualquiera de `SALEOR_API_URL`, `SALEOR_APP_TOKEN`,
`SIIGO_PRECIOS_INCLUYEN_IVA`, las credenciales o los números del catálogo, **se niega a arrancar** y el
log dice qué variables faltan (solo los nombres, nunca los valores). Como el token solo existe después
de instalar, encenderla antes de instalar la dejaría caída.

## 4. Sacar los números del catálogo de Siigo

Con `SIIGO_USERNAME`, `SIIGO_ACCESS_KEY` y `SIIGO_PARTNER_ID` ya puestos (no hace falta encender nada),
ejecuta en el servicio:

```sh
railway ssh -s app-facturacion -- node dist/scripts/catalogos-siigo.js
```

Solo lee: lista tipos de comprobante de factura de venta, vendedores, formas de pago, impuestos y
productos, con su número y nombre (nunca credenciales). Con eso llenas `SIIGO_DOCUMENTO_ID`,
`SIIGO_VENDEDOR_ID`, `SIIGO_FORMA_PAGO_ID`, `SIIGO_IMPUESTO_IVA_ID` y `SIIGO_CODIGO_ENVIO` (crea antes en
Siigo el producto «envío» si no existe). Si faltan credenciales sale con código 2 y dice cuáles.

## 5. Encender y primera factura real

1. Pon `SIIGO_ENVIAR_DIAN=false` (la factura se crea en Siigo **sin** timbrar ante la DIAN ni enviarse
   por correo) y `FACTURACION_ACTIVA=true`. Despliega y mira el log: debe decir
   `interruptor_encendido`; si dice que faltan variables, corrígelas.
2. Haz una compra real pequeña. Revisa **a mano en Siigo** esa factura: cliente, productos, IVA, envío,
   total y forma de pago. En las observaciones aparece `Pedido #<número>`.
3. Solo si está bien, pon `SIIGO_ENVIAR_DIAN=true` y despliega. Desde ahí, cada pedido pagado se factura
   y se timbra ante la DIAN.

## 6. Reconciliador: pedidos que quedaron a medias

Si un pedido quedó «a medias» (un despliegue o una caída en mitad de la factura, Saleor agotó sus
reintentos, o Siigo dio una respuesta dudosa), lo revisa:

```sh
railway ssh -s app-facturacion -- node dist/scripts/reconciliar.js
```

- **Por defecto no cambia nada**: muestra, pedido por pedido, qué encontró y qué propone. Antes de
  proponer nada **busca en Siigo** si ya existe una factura con `Pedido #<n>`.
- Revisa pedidos pagados de los últimos 30 días (`--desde aaaa-mm-dd` para otro rango) cuya marca lleve
  más de 60 minutos sin resolverse (`--umbral-min <minutos>` para otro umbral).
- Cada acción exige confirmar **ese** pedido: `--confirmar 1234` (se puede repetir; no hay «todos»).
- Si encontró la factura → propone **marcarla como emitida**. Se ejecuta con el servicio encendido:
  `... reconciliar.js --confirmar 1234`.
- Si **no** la encontró → propone **reemitir**. Solo la propone si la búsqueda se pudo comprobar con
  pedidos ya facturados; si no, no propone nada y hay que mirar en Siigo a mano. Un pedido en
  «revisión humana» nunca se reemite solo, y si aparecen varias facturas tampoco: eso se resuelve a
  mano (una doble factura solo se corrige con nota crédito).
- Salida: 0 bien; 1 si la búsqueda o una acción falló; 2 error de uso o de configuración.

**Reemitir exige `--servicio-detenido`**, y no es un trámite: con el servicio arriba, un reenvío de
Saleor en el mismo instante sería un segundo «facturador» que el servicio no ve. Además, reemitir exige
que quien ejecuta tenga `FACTURACION_ACTIVA=true` y la configuración completa.

Cómo hacerlo, en este orden:

1. Primero corre el reconciliador sin confirmar (arriba) y anota el número del pedido a reemitir.
2. **Detén el servicio** sin tocar sus variables: en el panel de Railway, quita el despliegue activo de
   `app-facturacion` (deja de recibir avisos de Saleor; Saleor los reintenta más tarde). **No lo detengas
   poniendo `FACTURACION_ACTIVA=false`:** apagada, la App le responde «recibido» a Saleor y esos pedidos
   pagados quedan sin factura y **sin marca**, así que el reconciliador tampoco los verá.
3. Con el servicio detenido no hay dónde hacer `railway ssh`; se ejecuta desde tu Mac, en la carpeta de
   `saleor-apps` (al día con `main` y con `pnpm install` hecho), con las variables del servicio:
   ```sh
   railway run -s app-facturacion -- pnpm --filter @licona/app-facturacion-siigo reconciliar --confirmar 1234 --servicio-detenido
   ```
4. **Vuelve a encender** el servicio (*Redeploy* del último despliegue) y comprueba `/api/health`.
   Hazlo pronto: Saleor reintenta un número limitado de veces; si el servicio pasa mucho tiempo detenido,
   los pedidos pagados en ese rato pueden quedarse sin factura.

## 7. Cómo apagarla

- **Dejar de facturar:** `FACTURACION_ACTIVA=false` y desplegar. La App sigue viva pero no factura.
  Ojo: los pedidos pagados mientras está apagada **no se facturan después solos** (ni el reconciliador
  los ve); hay que facturarlos a mano en Siigo.
- **Apagado total:** quitar el despliegue del servicio en Railway. Saleor reintentará los avisos un rato
  y luego desistirá.

## 8. Notas crédito: la tienda avisa, tú las haces (B-3205)

Decisión de B-2818 punto 5: las notas crédito las haces tú a mano en Siigo; la App **no emite nada**, solo avisa.

- **Qué detecta:** un pedido con marca `facturacion.siigo` = `emitida` que recibe una devolución. Saleor dispara
  `ORDER_REFUNDED` cada vez que sube lo devuelto de una transacción: reembolso de Wompi/Mercado Pago
  (`REFUND_SUCCESS`) o devolución manual con `transactionCreate`/`transactionUpdate` + `amountRefunded`. La App
  se suscribe a ese evento (segundo webhook del manifiesto) y lee `totalRefunded` del pedido. Funciona aunque
  `FACTURACION_ACTIVA` esté apagada (solo necesita Saleor).
- **Cómo avisa (canal):** una línea de log de `app-facturacion` con el literal «revisión humana» (el mismo
  canal que usa el resto del repo, ver `apps/wompi/docs/conciliacion.md` → B-1090), con número de pedido,
  nombre de la factura de Siigo, importe devuelto, total devuelto, moneda y fecha. Sin datos del comprador.
  No hay correo ni infraestructura nueva. **Pendiente fuera de este repo:** que el vigilante
  (`scripts/railway-seguro/revision_humana_wompi.py`, repo raíz de ecommerce) también lea los logs de
  `app-facturacion`; hoy solo lee `app-wompi`. Mientras tanto la fuente de verdad es la marca del pedido y
  el comando de abajo.
- **Marca anti-repetición:** `privateMetadata["facturacion.siigo.nota_credito"]` = JSON
  `{estado: "pendiente_manual" | "hecha", importeAvisado, moneda, avisadoEn, hechaEn?}`. Una reentrega del
  mismo evento no vuelve a avisar. Si luego hay **otra** devolución (el total devuelto supera `importeAvisado`),
  avisa de nuevo por la diferencia y la marca vuelve a `pendiente_manual`: cada devolución es una nota crédito.
- **Ver y cerrar las pendientes:**

  ```sh
  railway ssh -s app-facturacion -- node dist/scripts/notas-credito.js              # lista (no cambia nada)
  railway ssh -s app-facturacion -- node dist/scripts/notas-credito.js --hecha 1234 # la marca como hecha
  ```
  (`--desde aaaa-mm-dd` cambia el rango de la lista; por defecto 90 días.)
- **Límites conocidos:** una devolución sobre un pedido cuya factura aún no está `emitida` (en curso, pendiente,
  error) no avisa, y al emitirse la factura después tampoco; en ese caso el reembolso ya era previo a la
  factura y hay que revisarlo a mano. Al desplegar este cambio hay que **actualizar la App en Saleor**
  (el manifiesto lleva un webhook nuevo); el aviso de deriva (B-406) lo grita en el log si no se hace.

## Pendientes conocidos

- **(LOW) Sin apagado ordenado.** Cuando Railway despliega una versión nueva detiene la anterior sin
  esperar a que termine la factura en curso. Puede quedar algún pedido «en curso»; el reconciliador lo
  recoge (pasado el umbral de 60 minutos). No está implementado; solo documentado.
- La forma real de las respuestas de Siigo (listado de facturas, catálogos) no se ha probado contra la
  cuenta real: la primera factura y la primera corrida de los dos scripts son también la prueba.
- Añadir `app-facturacion` a la receta de Railway (`plantilla.toml`) y a su candado de variables cuando
  el servicio exista.

## 7. «Factura a nombre de» (B-3204)

Si el comprador pide la factura con su cédula, cédula de extranjería o NIT, el pedido trae esos datos en
`facturacion.documento` y la factura sale a su nombre. **El cliente debe existir y estar activo en Siigo**
(créalo a mano con su cédula o NIT; el NIT va **sin dígito de verificación** en la identificación). Si no
existe, Siigo rechaza la factura y el pedido queda en `error` con el código de Siigo: se crea el cliente en
Siigo y se reintenta a mano. Un documento ilegible o con dígito de verificación incorrecto deja el pedido en
`error` (`mapeo:documento_invalido`) sin llamar a Siigo. Sin documento, sigue saliendo a consumidor final.

La creación automática del cliente **no está implementada**: Siigo exige tipo de persona, dirección con
códigos DANE de la ciudad, responsabilidades fiscales y contacto, datos que el checkout no recoge; crearlo
sin ellos sería a ciegas. Sin medir contra la API real: que el NIT vaya sin dígito de verificación y el código
exacto de error cuando el cliente no existe.
