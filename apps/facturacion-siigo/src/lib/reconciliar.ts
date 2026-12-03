import { parseArgs } from 'node:util'
import type { ClienteSiigoLectura, FacturaListada } from '../providers/siigo/cliente.js'
import { leerMarca, type MarcaFacturacion } from './idempotencia.js'
import type { LoggerEmision, OrquestadorEmision } from './orquestar-emision.js'
import type { ClienteSaleorReconciliacion, PedidoConMarca } from './saleor-client.js'

/**
 * Reconciliador de facturas en curso o dudosas (B-440 parte 4, B-2816).
 *
 * Revisa los pedidos pagados cuya marca `facturacion.siigo` quedó en `en_curso`
 * (más vieja que el umbral: un deploy o una caída a mitad de emisión),
 * `pendiente` (Saleor agotó sus reintentos), `revision_humana` (resultado ambiguo
 * de Siigo) o ilegible, y para cada uno BUSCA PRIMERO en Siigo si la factura ya
 * existe:
 *
 *  - una factura con `observations` = `Pedido #<n>` → propone marcar `emitida`
 *    con su id y nombre;
 *  - ninguna → propone reemitir, reusando la orquestación del webhook (candado,
 *    `en_curso` + relectura con nonce, clasificación de errores): el reconciliador
 *    solo devuelve la marca a `pendiente` y llama a `OrquestadorEmision.emitir`;
 *  - varias, o la búsqueda falló → nada; lo resuelve una persona (una doble
 *    factura solo se corrige con nota crédito).
 *
 * «No existe» se acepta solo si la búsqueda está VERIFICADA: hasta
 * `CONTROLES_MAX` pedidos ya facturados (marca `emitida` con `siigoId`) entran en
 * la ventana de búsqueda y su factura tiene que aparecer con `Pedido #<n>`. Si no
 * hay control o alguno falla (p. ej. el listado no trae `observations`), no se
 * propone reemitir; marcar `emitida` sí (una coincidencia exacta es evidencia).
 *
 * Por defecto NO hace nada (dry-run): cada acción exige `--confirmar <n>` POR
 * PEDIDO, sin comodín. Un `revision_humana` nunca se reemite solo. Reemitir exige
 * además `--servicio-detenido`: con el servicio arriba, una reentrega del webhook
 * en el mismo instante sería un segundo escritor que el candado en memoria del
 * servidor no ve (ver «una sola réplica» en `orquestar-emision.ts`).
 *
 * Límites de la búsqueda (API de Siigo NO verificada en real):
 *  - `GET /v1/invoices` no filtra por observaciones: se listan las facturas
 *    creadas (`created_start`) desde el día anterior a la creación del pedido
 *    más antiguo y se comparan las observaciones aquí.
 *  - Una factura cuya observación se editó a mano en Siigo, o creada fuera de
 *    esta App sin `Pedido #<n>`, NO aparece: la persona que confirma debe mirar
 *    también en Siigo.
 *  - El listado se recorre entero o se aborta (tope de páginas): un listado
 *    truncado no prueba que la factura no exista.
 *
 * El umbral (`--umbral-min`) aparta los `en_curso`, `pendiente` y
 * `revision_humana` recientes: puede haber una emisión, un reintento de Saleor o
 * una factura aún procesándose en Siigo.
 */

export const UMBRAL_POR_DEFECTO_MIN = 60
export const VENTANA_POR_DEFECTO_DIAS = 30
const DIA_MS = 24 * 60 * 60 * 1000
/** Pedidos ya facturados que se usan para verificar la búsqueda. */
export const CONTROLES_MAX = 3

export type EstadoCandidato = 'en_curso' | 'pendiente' | 'revision_humana' | 'ilegible'

export interface Candidato extends PedidoConMarca {
  estado: EstadoCandidato
  /** Marca parseada; `null` si es ilegible. */
  marca: MarcaFacturacion | null
  /** Dentro del umbral: puede haber una emisión, un reintento o una factura en proceso. */
  reciente: boolean
}

export type Accion = 'marcar_emitida' | 'reemitir' | 'ninguna'
export type MotivoPlan =
  | 'factura_encontrada'
  | 'sin_factura_en_siigo'
  | 'varias_facturas_en_siigo'
  | 'busqueda_fallida'
  | 'busqueda_no_verificada'
  | 'reciente'

/** Si la búsqueda en Siigo encontró las facturas de los pedidos de control. */
export type Verificacion = 'verificada' | 'sin_control' | 'control_fallido'

export interface Plan {
  candidato: Candidato
  accion: Accion
  motivo: MotivoPlan
  /** Facturas de Siigo que coinciden con el pedido. */
  facturas: FacturaListada[]
  /** Resultado de la ejecución; ausente si no se confirmó. */
  ejecucion?: string
}

export interface DependenciasReconciliar {
  saleor: ClienteSaleorReconciliacion
  siigo: Pick<ClienteSiigoLectura, 'listarFacturas'>
  /** Perezoso: solo se construye (y exige la configuración completa) si se reemite. */
  crearOrquestador: () => OrquestadorEmision
  log: LoggerEmision
  ahora?: () => Date
}

export interface OpcionesReconciliar {
  /** Pedidos creados desde esta fecha. */
  desde: Date
  umbralMs: number
  /** Números de pedido confirmados para ejecutar su acción. */
  confirmar: ReadonlySet<string>
  /** `--servicio-detenido`: quien ejecuta declara que el servicio de la App está parado. */
  servicioDetenido: boolean
}

export interface Informe {
  planes: Plan[]
  /** `--confirmar` que no corresponden a ningún candidato. */
  confirmacionesSinCandidato: string[]
  errorBusqueda?: string
  verificacion?: Verificacion
}

const ESTADOS_CANDIDATOS = new Set<string>(['en_curso', 'pendiente', 'revision_humana'])

function esReciente(marca: MarcaFacturacion, ahora: Date, umbralMs: number): boolean {
  if (marca.estado === 'emitida' || marca.estado === 'error') return false
  const instante = marca.intentoEn ? Date.parse(marca.intentoEn) : Number.NaN
  return Number.isFinite(instante) && ahora.getTime() - instante < umbralMs
}

/** Pedidos que el reconciliador debe revisar, en el orden del listado. */
export function seleccionarCandidatos(pedidos: readonly PedidoConMarca[], ahora: Date, umbralMs: number): Candidato[] {
  const candidatos: Candidato[] = []
  for (const p of pedidos) {
    const lectura = leerMarca(p.marcaCruda)
    if (lectura.tipo === 'ausente') continue
    if (lectura.tipo === 'ilegible') {
      candidatos.push({ ...p, estado: 'ilegible', marca: null, reciente: false })
      continue
    }
    const { marca } = lectura
    if (!ESTADOS_CANDIDATOS.has(marca.estado)) continue
    candidatos.push({ ...p, estado: marca.estado as EstadoCandidato, marca, reciente: esReciente(marca, ahora, umbralMs) })
  }
  return candidatos
}

/** `observations` de Siigo contiene `Pedido #<numero>` (sin otro dígito pegado). Ver `mapear-factura.ts`. */
export function coincideObservacion(observaciones: string | undefined, numero: string): boolean {
  if (!observaciones || !/^\d+$/.test(numero)) return false
  return new RegExp(`(^|\\s)Pedido #${numero}(?!\\d)`).test(observaciones)
}

interface Control {
  numero: string
  creado: string
  siigoId: string
}

/** Los pedidos ya facturados más recientes, para verificar la búsqueda. */
function seleccionarControles(pedidos: readonly PedidoConMarca[]): Control[] {
  const controles: Control[] = []
  for (const p of pedidos) {
    const lectura = leerMarca(p.marcaCruda)
    if (lectura.tipo !== 'valida' || lectura.marca.estado !== 'emitida' || !lectura.marca.siigoId) continue
    controles.push({ numero: p.numero, creado: p.creado, siigoId: lectura.marca.siigoId })
  }
  return controles.sort((a, b) => Date.parse(b.creado) - Date.parse(a.creado)).slice(0, CONTROLES_MAX)
}

function verificar(controles: readonly Control[], facturas: readonly FacturaListada[]): Verificacion {
  if (controles.length === 0) return 'sin_control'
  const ok = controles.every((c) => facturas.some((f) => f.id === c.siigoId && coincideObservacion(f.observaciones, c.numero)))
  return ok ? 'verificada' : 'control_fallido'
}

/** `created_start` de la búsqueda: el día anterior al pedido más antiguo (candidatos y controles, UTC). */
function fechaBusqueda(pedidos: ReadonlyArray<{ creado: string }>): string {
  const minimo = Math.min(...pedidos.map((c) => Date.parse(c.creado)))
  return new Date(minimo - DIA_MS).toISOString().slice(0, 10)
}

interface Busqueda {
  facturas: FacturaListada[] | null
  verificacion?: Verificacion
  error?: string
}

function planificar(candidato: Candidato, busqueda: Busqueda): Plan {
  const base = { candidato, facturas: [] as FacturaListada[] }
  if (candidato.reciente) return { ...base, accion: 'ninguna', motivo: 'reciente' }
  if (busqueda.facturas === null) return { ...base, accion: 'ninguna', motivo: 'busqueda_fallida' }
  const coinciden = busqueda.facturas.filter((f) => coincideObservacion(f.observaciones, candidato.numero))
  if (coinciden.length === 1) return { candidato, facturas: coinciden, accion: 'marcar_emitida', motivo: 'factura_encontrada' }
  if (coinciden.length > 1) return { candidato, facturas: coinciden, accion: 'ninguna', motivo: 'varias_facturas_en_siigo' }
  if (busqueda.verificacion !== 'verificada') return { ...base, accion: 'ninguna', motivo: 'busqueda_no_verificada' }
  return { ...base, accion: 'reemitir', motivo: 'sin_factura_en_siigo' }
}

async function buscarFacturas(
  deps: DependenciasReconciliar,
  candidatos: readonly Candidato[],
  pedidos: readonly PedidoConMarca[],
): Promise<Busqueda> {
  const aBuscar = candidatos.filter((c) => !c.reciente)
  if (aBuscar.length === 0) return { facturas: [] }
  const controles = seleccionarControles(pedidos)
  try {
    const facturas = await deps.siigo.listarFacturas({ creadoDesde: fechaBusqueda([...aBuscar, ...controles]) })
    return { facturas, verificacion: verificar(controles, facturas) }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    deps.log.error({ error }, 'Reconciliador: la búsqueda de facturas en Siigo falló; no se ejecuta nada')
    return { facturas: null, error }
  }
}

/** Escribe `marca` solo si la marca actual sigue siendo la del listado. */
async function escribirSiNoCambio(deps: DependenciasReconciliar, c: Candidato, marca: MarcaFacturacion): Promise<boolean> {
  const actual = await deps.saleor.leerPedido(c.id)
  if (!actual || actual.marcaCruda !== c.marcaCruda) return false
  await deps.saleor.escribirMarca(c.id, marca)
  return true
}

async function ejecutarPlan(deps: DependenciasReconciliar, plan: Plan, ahora: Date, servicioDetenido: boolean): Promise<string> {
  const { candidato: c } = plan
  const intentos = c.marca?.intentos ?? 0
  if (plan.accion === 'marcar_emitida') {
    const [f] = plan.facturas
    const emitida: MarcaFacturacion = {
      estado: 'emitida',
      siigoId: f.id,
      ...(f.nombre ? { nombre: f.nombre } : {}),
      intentos,
      intentoEn: c.marca?.intentoEn ?? ahora.toISOString(),
      codigo: 'reconciliador:factura_encontrada',
    }
    return (await escribirSiNoCambio(deps, c, emitida)) ? 'marca_emitida_escrita' : 'marca_cambio'
  }
  if (plan.accion !== 'reemitir') return 'no_ejecutable'
  if (!servicioDetenido) return 'requiere_servicio_detenido'
  const pendiente: MarcaFacturacion = {
    estado: 'pendiente',
    intentos,
    intentoEn: ahora.toISOString(),
    codigo: 'reconciliador:reemision_confirmada',
  }
  if (!(await escribirSiNoCambio(deps, c, pendiente))) return 'marca_cambio'
  const r = await deps.crearOrquestador().emitir(c.id, deps.log)
  return `reemision:${r.cuerpo.facturacion}:${r.status}`
}

async function ejecutarConfirmado(deps: DependenciasReconciliar, plan: Plan, ahora: Date, servicioDetenido: boolean): Promise<string> {
  try {
    return await ejecutarPlan(deps, plan, ahora, servicioDetenido)
  } catch (err) {
    const clase = err instanceof Error ? err.name : typeof err
    deps.log.error({ numero: plan.candidato.numero, clase }, 'Reconciliador: fallo ejecutando la acción confirmada')
    return `fallo:${clase}`
  }
}

/** Lista, busca, planifica y ejecuta SOLO lo confirmado por pedido. */
export async function reconciliar(deps: DependenciasReconciliar, opciones: OpcionesReconciliar): Promise<Informe> {
  const ahora = (deps.ahora ?? (() => new Date()))()
  const pedidos = await deps.saleor.listarPedidosPagados(opciones.desde)
  const candidatos = seleccionarCandidatos(pedidos, ahora, opciones.umbralMs)
  const busqueda = await buscarFacturas(deps, candidatos, pedidos)
  const planes: Plan[] = []
  for (const c of candidatos) {
    const plan = planificar(c, busqueda)
    // Secuencial a propósito: cada reemisión pasa por la orquestación y su candado.
    if (opciones.confirmar.has(c.numero)) {
      plan.ejecucion = await ejecutarConfirmado(deps, plan, ahora, opciones.servicioDetenido)
    }
    planes.push(plan)
  }
  const numeros = new Set(candidatos.map((c) => c.numero))
  const confirmacionesSinCandidato = [...opciones.confirmar].filter((n) => !numeros.has(n))
  return {
    planes,
    confirmacionesSinCandidato,
    ...(busqueda.error ? { errorBusqueda: busqueda.error } : {}),
    ...(busqueda.verificacion ? { verificacion: busqueda.verificacion } : {}),
  }
}

function lineaPlan(p: Plan): string {
  const c = p.candidato
  const facturas = p.facturas.map((f) => `${f.nombre ?? 'sin nombre'} (${f.id})`).join(', ')
  const partes = [`#${c.numero}`, `[${c.estado}]`, `→ ${p.accion}`, `(${p.motivo})`]
  if (facturas) partes.push(`factura: ${facturas}`)
  if (c.marca?.codigo) partes.push(`último código: ${c.marca.codigo}`)
  if (p.ejecucion) partes.push(`${esCambio(p.ejecucion) ? 'EJECUTADO' : 'NO EJECUTADO'}: ${p.ejecucion}`)
  else if (p.accion !== 'ninguna') partes.push(`propuesta (usar --confirmar ${c.numero}${p.accion === 'reemitir' ? ' --servicio-detenido' : ''})`)
  return partes.join(' ')
}

/** La ejecución cambió algo (marca escrita o reemisión intentada). */
function esCambio(ejecucion: string): boolean {
  return ejecucion === 'marca_emitida_escrita' || ejecucion.startsWith('reemision:')
}

const TEXTO_VERIFICACION: Record<Verificacion, string> = {
  verificada: 'Búsqueda verificada con facturas de control.',
  sin_control: '⚠️ Sin pedidos ya facturados en el rango para verificar la búsqueda: no se propone reemitir (ampliar --desde).',
  control_fallido: '⚠️ Una factura de control no apareció con su «Pedido #<n>»: la búsqueda no es fiable y no se propone reemitir.',
}

/** Texto del informe para la terminal. Sin observaciones ni datos del comprador. */
export function formatearInforme(informe: Informe): string[] {
  const lineas: string[] = []
  if (informe.errorBusqueda) lineas.push(`⚠️ Búsqueda en Siigo fallida: ${informe.errorBusqueda}. No se ejecutó nada.`)
  if (informe.verificacion) lineas.push(TEXTO_VERIFICACION[informe.verificacion])
  if (informe.planes.length === 0) lineas.push('Sin pedidos en_curso viejos, pendientes, en revisión o con marca ilegible.')
  lineas.push(...informe.planes.map(lineaPlan))
  for (const n of informe.confirmacionesSinCandidato) lineas.push(`--confirmar ${n}: no es un pedido a reconciliar; no se tocó.`)
  const cambios = informe.planes.filter((p) => p.ejecucion && esCambio(p.ejecucion)).length
  if (cambios) lineas.push(`${cambios} acción(es) ejecutada(s).`)
  else if (informe.planes.some((p) => p.ejecucion)) lineas.push('No se cambió nada.')
  else lineas.push('DRY-RUN: no se cambió nada. Cada acción exige --confirmar <número de pedido>.')
  return lineas
}

function enteroPositivo(valor: string, nombre: string): number {
  if (!/^[1-9]\d*$/.test(valor)) throw new Error(`${nombre} debe ser un entero positivo`)
  return Number(valor)
}

/** Argumentos del CLI. Lanza con un mensaje claro ante cualquier valor inválido. */
export function parsearArgumentos(argv: string[], ahora: Date): OpcionesReconciliar {
  const { values } = parseArgs({
    args: argv,
    options: {
      confirmar: { type: 'string', multiple: true },
      'umbral-min': { type: 'string' },
      desde: { type: 'string' },
      'servicio-detenido': { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  })
  const confirmar = (values.confirmar ?? []).map((n) => String(enteroPositivo(n.replace(/^#/, ''), '--confirmar')))
  const umbralMin = values['umbral-min'] ? enteroPositivo(values['umbral-min'], '--umbral-min') : UMBRAL_POR_DEFECTO_MIN
  let desde = new Date(ahora.getTime() - VENTANA_POR_DEFECTO_DIAS * DIA_MS)
  if (values.desde) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.desde) || Number.isNaN(Date.parse(values.desde))) {
      throw new Error('--desde debe ser una fecha yyyy-MM-dd')
    }
    desde = new Date(`${values.desde}T00:00:00Z`)
  }
  return { desde, umbralMs: umbralMin * 60 * 1000, confirmar: new Set(confirmar), servicioDetenido: values['servicio-detenido'] === true }
}
