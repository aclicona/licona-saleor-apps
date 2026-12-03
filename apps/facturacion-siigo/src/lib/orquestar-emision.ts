import { randomUUID } from 'node:crypto'
import type { ConfigSiigo } from '../config.js'
import { ErrorDeMapeo, mapearFactura, type CuerpoFacturaSiigo } from '../providers/siigo/mapear-factura.js'
import { ErrorSiigo, type ClienteSiigo, type FacturaCreada } from '../providers/siigo/cliente.js'
import { decidirEmision, type MarcaFacturacion, type MotivoNoEmitir } from './idempotencia.js'
import { ErrorSaleor, type ClienteSaleor } from './saleor-client.js'

/**
 * Orquestación de la emisión de una factura al llegar ORDER_FULLY_PAID (B-440
 * parte 3, B-2815). Dependencias inyectadas: clientes de Saleor y Siigo, config
 * de Siigo y reloj; el logger llega en cada llamada (es el del request).
 *
 * Secuencia (la pregunta en cada paso es «¿puede esto acabar en DOS facturas?»):
 *
 *  1. Leer pedido + marca `facturacion.siigo` → `decidirEmision`. Solo emite sin
 *     marca o con `pendiente`.
 *  2. Escribir `en_curso` (intentoEn + intentos + `nonce` único) y RELEER: si la
 *     marca releída no es exactamente la escrita (nonce incluido), no se emite. El
 *     nonce distingue a dos escritores con el mismo reloj y el mismo nº de intento.
 *  3. `mapearFactura`; si falla → `error` con el código del mapeo, 200.
 *  4. `crearFactura` → `emitida` (200) | `no_creada` → `pendiente` + 503 (Saleor
 *     reintenta) | `validacion` → `error` (200) | `ambiguo` → `revision_humana`
 *     (200; NUNCA reintento).
 *
 * Respuesta ante fallos de Saleor:
 *  - Leer el pedido falla → 503: no se escribió nada ni se llamó a Siigo.
 *  - Escribir `en_curso` falla → 503: Siigo no se llamó. Si la escritura sí llegó
 *    a aplicarse, el reintento encuentra `en_curso` y se detiene (revisión humana),
 *    que es el lado seguro.
 *  - Releer falla → se intenta devolver la marca a `pendiente` (es verdad: Siigo
 *    no se llamó) y 503. Si esa reversión también falla queda `en_curso` y los
 *    reintentos se detienen ahí.
 *  - Escribir la marca final falla → se reintenta una vez; si sigue fallando se
 *    loguea (con el id de Siigo si lo hay) y se responde 200 salvo en `no_creada`
 *    (503, nada emitido). `en_curso` queda y bloquea cualquier reemisión.
 *
 * Webhook concurrente del mismo pedido (candado ocupado) → 503, NO 200: Saleor
 * espera ~18 s la respuesta y reintenta a los 10/20/40 s; si un reintento llega
 * mientras la primera entrega sigue viva y se le responde 200, Saleor deja de
 * reintentar, y si la primera acaba en `no_creada` (marca `pendiente`) nadie
 * volvería a intentarlo: pedido pagado sin factura. Con 503 el siguiente reintento
 * encuentra emitida/pendiente/en_curso y se comporta bien.
 *
 * ⚠️ UNA SOLA RÉPLICA. Saleor no tiene compare-and-set sobre metadata: la
 * relectura (con nonce) detecta a otro escritor solo si escribió entre nuestra
 * escritura y nuestra lectura, no lo impide. El candado en memoria por id de pedido
 * cierra la carrera dentro de este proceso; con dos réplicas (el solapamiento de
 * deploys de Railway cuenta) dos webhooks simultáneos del mismo pedido podrían
 * facturar dos veces. No escalar este servicio horizontalmente.
 */

/** Mínimo que el orquestador necesita del logger (pino / request.log lo cumplen). */
export interface LoggerEmision {
  info(obj: object, msg: string): void
  warn(obj: object, msg: string): void
  error(obj: object, msg: string): void
}

export interface DependenciasEmision {
  saleor: ClienteSaleor
  siigo: ClienteSiigo
  config: ConfigSiigo
  /** Reloj inyectable: fecha de la factura y `intentoEn`. */
  ahora?: () => Date
  /** Generador del nonce de `en_curso` (por defecto `crypto.randomUUID`). */
  nonce?: () => string
}

export type EstadoRespuesta =
  | 'emitida'
  | 'omitida'
  | 'en_curso'
  | 'pendiente'
  | 'error'
  | 'revision_humana'
  | 'fallo_saleor'

export interface ResultadoEmision {
  status: 200 | 503
  cuerpo: { facturacion: EstadoRespuesta; motivo?: string }
}

export interface OrquestadorEmision {
  emitir(orderId: string, log: LoggerEmision): Promise<ResultadoEmision>
}

/** Motivo de «no emitir» propio de la orquestación, además de los de `decidirEmision`. */
type MotivoOmision = MotivoNoEmitir | 'pedido_no_encontrado' | 'marca_cambio_al_releer' | 'webhook_concurrente'

const INTENTOS_MARCA_FINAL = 2

/** Saleor entrega un webhook asíncrono 1 vez + 5 reintentos; a partir de aquí nadie reintenta. */
export const INTENTOS_SALEOR = 6

function respuesta(status: 200 | 503, facturacion: EstadoRespuesta, motivo?: string): ResultadoEmision {
  return { status, cuerpo: motivo ? { facturacion, motivo } : { facturacion } }
}

function camposErrorSaleor(err: unknown): object {
  // Solo tipo/status/códigos: el mensaje de un error GraphQL no se repite en el log.
  if (err instanceof ErrorSaleor) return { tipo: err.tipo, status: err.status, codigos: err.codigos }
  return { tipo: 'inesperado', clase: err instanceof Error ? err.name : typeof err }
}

function codigoSiigo(err: ErrorSiigo): string {
  const partes = ['siigo', err.clase, String(err.status ?? 'sin_status')]
  if (err.codigos.length) partes.push(err.codigos.join(','))
  return partes.join(':')
}

/** El cuerpo mapeado más el interruptor de DIAN (timbrado + correo). */
function conEnvioDian(cuerpo: CuerpoFacturaSiigo, enviarDian: boolean): CuerpoFacturaSiigo {
  return { ...cuerpo, stamp: { send: enviarDian }, mail: { send: enviarDian } }
}

export function crearOrquestadorEmision(deps: DependenciasEmision): OrquestadorEmision {
  const { saleor, siigo, config } = deps
  const ahora = deps.ahora ?? (() => new Date())
  const nuevoNonce = deps.nonce ?? randomUUID
  /** Pedidos con una emisión en vuelo en ESTE proceso (ver «una sola réplica»). */
  const enVuelo = new Set<string>()

  /** Escribe la marca final con un reintento; `false` si no quedó escrita. */
  async function escribirFinal(orderId: string, marca: MarcaFacturacion, log: LoggerEmision): Promise<boolean> {
    for (let intento = 1; intento <= INTENTOS_MARCA_FINAL; intento++) {
      try {
        await saleor.escribirMarca(orderId, marca)
        return true
      } catch (err) {
        log.warn({ estadoMarca: marca.estado, intento, ...camposErrorSaleor(err) }, 'No se pudo escribir la marca final')
      }
    }
    log.error(
      { estadoMarca: marca.estado, siigoId: marca.siigoId, codigo: marca.codigo },
      'La marca final NO quedó escrita: el pedido queda en_curso y bloqueado para revisión humana',
    )
    return false
  }

  async function emitirSinCandado(orderId: string, log: LoggerEmision): Promise<ResultadoEmision> {
    // 1. Leer pedido y marca.
    let leido
    try {
      leido = await saleor.leerPedido(orderId)
    } catch (err) {
      log.error({ paso: 'leer_pedido', ...camposErrorSaleor(err) }, 'Fallo leyendo el pedido en Saleor: se pide reintento')
      return respuesta(503, 'fallo_saleor', 'leer_pedido')
    }
    if (!leido) return omitir(log, 'pedido_no_encontrado')

    const decision = decidirEmision(leido.marcaCruda)
    if (!decision.emitir) return omitir(log, decision.motivo, decision.marca.estado)

    // 2. Marca en_curso y relectura.
    const instante = ahora()
    const intentos = (decision.marca?.intentos ?? 0) + 1
    // `base` es lo común a todas las marcas de este intento; el nonce solo va en
    // `en_curso` (sirve para la relectura, no para las marcas finales).
    const base: MarcaFacturacion = { estado: 'en_curso', intentoEn: instante.toISOString(), intentos }
    const enCurso: MarcaFacturacion = { ...base, nonce: nuevoNonce() }
    try {
      await saleor.escribirMarca(orderId, enCurso)
    } catch (err) {
      log.error({ paso: 'escribir_en_curso', ...camposErrorSaleor(err) }, 'Fallo escribiendo la marca en_curso: se pide reintento (Siigo no se llamó)')
      return respuesta(503, 'fallo_saleor', 'escribir_en_curso')
    }

    let releido
    try {
      releido = await saleor.leerPedido(orderId)
    } catch (err) {
      log.error({ paso: 'releer', ...camposErrorSaleor(err) }, 'Fallo releyendo el pedido: se devuelve a pendiente y se pide reintento (Siigo no se llamó)')
      await escribirFinal(orderId, { ...base, estado: 'pendiente' }, log)
      return respuesta(503, 'fallo_saleor', 'releer')
    }
    if (!releido || releido.marcaCruda !== JSON.stringify(enCurso)) {
      return omitir(log, 'marca_cambio_al_releer')
    }

    // 3. Mapear.
    let cuerpo: CuerpoFacturaSiigo
    try {
      cuerpo = conEnvioDian(mapearFactura(releido.pedido, config, instante), config.enviarDian)
    } catch (err) {
      const codigo = err instanceof ErrorDeMapeo ? `mapeo:${err.codigo}` : 'mapeo:inesperado'
      log.warn({ codigo, detalle: err instanceof ErrorDeMapeo ? err.detalle : undefined }, 'Pedido no facturable: queda en error (no se reintenta)')
      await escribirFinal(orderId, { ...base, estado: 'error', codigo }, log)
      return respuesta(200, 'error', codigo)
    }

    // 4. Emitir.
    let factura: FacturaCreada
    try {
      factura = await siigo.crearFactura(cuerpo)
    } catch (err) {
      return await resolverFalloSiigo(orderId, base, err, log)
    }
    const emitida: MarcaFacturacion = {
      estado: 'emitida',
      siigoId: factura.id,
      ...(factura.nombre ? { nombre: factura.nombre } : {}),
      intentoEn: base.intentoEn,
      intentos,
    }
    log.info({ siigoId: factura.id, numero: factura.numero, intentos, enviarDian: config.enviarDian }, 'Factura emitida en Siigo')
    // Aunque la marca no quede escrita, 200: un 5xx haría reintentar y emitir otra.
    await escribirFinal(orderId, emitida, log)
    return respuesta(200, 'emitida')
  }

  async function resolverFalloSiigo(
    orderId: string,
    base: MarcaFacturacion,
    err: unknown,
    log: LoggerEmision,
  ): Promise<ResultadoEmision> {
    // Un error que no es de Siigo (bug) se trata como ambiguo: no sabemos si salió.
    const error = err instanceof ErrorSiigo ? err : new ErrorSiigo('ambiguo', 'crear_factura', 'error inesperado del cliente')
    const codigo = codigoSiigo(error)
    const campos = { clase: error.clase, status: error.status, codigos: error.codigos, motivo: error.motivo }
    if (error.clase === 'no_creada') {
      log.warn(campos, 'Siigo no creó la factura: queda pendiente; 503 para que Saleor la reentregue (máx. 5 reintentos)')
      await escribirFinal(orderId, { ...base, estado: 'pendiente', codigo }, log)
      if (base.intentos >= INTENTOS_SALEOR) {
        log.error(
          { orderId, intentos: base.intentos, codigo },
          'Reintentos agotados: el pedido queda pendiente y Saleor no volverá a entregarlo; requiere relanzar la emisión a mano',
        )
      }
      return respuesta(503, 'pendiente', codigo)
    }
    if (error.clase === 'validacion') {
      log.warn(campos, 'Siigo rechazó la factura: queda en error (no se reintenta)')
      await escribirFinal(orderId, { ...base, estado: 'error', codigo }, log)
      return respuesta(200, 'error', codigo)
    }
    log.error(campos, 'Resultado ambiguo en Siigo: revisión humana, NUNCA reintento automático')
    await escribirFinal(orderId, { ...base, estado: 'revision_humana', codigo }, log)
    return respuesta(200, 'revision_humana', codigo)
  }

  return {
    async emitir(orderId, log) {
      if (enVuelo.has(orderId)) return omitir(log, 'webhook_concurrente')
      enVuelo.add(orderId)
      try {
        return await emitirSinCandado(orderId, log)
      } finally {
        enVuelo.delete(orderId)
      }
    },
  }
}

function omitir(log: LoggerEmision, motivo: MotivoOmision, estadoMarca?: string): ResultadoEmision {
  if (motivo === 'webhook_concurrente') {
    log.warn({ motivo }, 'Otra entrega del mismo pedido sigue en vuelo: 503 para que Saleor reintente más tarde')
    return respuesta(503, 'en_curso', motivo)
  }
  // Solo `ya_emitida` es el camino normal; cualquier otro motivo merece atención.
  if (motivo === 'ya_emitida') log.info({ motivo, estadoMarca }, 'No se emite factura: ya emitida')
  else log.warn({ motivo, estadoMarca }, 'No se emite factura')
  return respuesta(200, 'omitida', motivo)
}
