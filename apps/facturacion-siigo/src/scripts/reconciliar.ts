/**
 * CLI del reconciliador de facturas (B-440 parte 4, B-2816). Lógica en `lib/reconciliar.ts`.
 *
 *   pnpm --filter @licona/app-facturacion-siigo reconciliar                    # dry-run
 *   pnpm --filter @licona/app-facturacion-siigo reconciliar --confirmar 1234   # ejecuta SOLO el pedido #1234
 *   ... --confirmar 1234 --servicio-detenido                                  # necesario si la acción es reemitir
 *   (en la imagen: node dist/scripts/reconciliar.js [...])
 *
 * Opciones: --confirmar <n> (repetible), --servicio-detenido, --umbral-min <min> (60),
 * --desde yyyy-MM-dd (hace 30 días). Salida: 0 bien, 1 búsqueda o ejecución fallida, 2 uso/config.
 * Entorno: SALEOR_API_URL, SALEOR_APP_TOKEN y las credenciales de Siigo; reemitir exige
 * además FACTURACION_ACTIVA=true con la configuración completa. Nunca imprime credenciales.
 */
import { cargarConfig, credencialesSiigoDesdeEntorno } from '../config.js'
import { crearOrquestadorEmision, type LoggerEmision } from '../lib/orquestar-emision.js'
import { formatearInforme, parsearArgumentos, reconciliar } from '../lib/reconciliar.js'
import { ErrorSaleor, clienteSaleorDesdeEntorno } from '../lib/saleor-client.js'
import { crearClienteSiigo } from '../providers/siigo/cliente.js'

/** Eventos de la orquestación a stderr en JSON (los campos ya vienen sin datos personales). */
function registro(nivel: string): (obj: object, msg: string) => void {
  return (obj, msg) => process.stderr.write(`${JSON.stringify({ nivel, msg, ...obj })}\n`)
}
const logCli: LoggerEmision = { info: registro('info'), warn: registro('warn'), error: registro('error') }

async function main(): Promise<void> {
  const opciones = parsearArgumentos(process.argv.slice(2), new Date())
  const saleor = clienteSaleorDesdeEntorno()
  const siigo = crearClienteSiigo(credencialesSiigoDesdeEntorno())
  const crearOrquestador = () => {
    const config = cargarConfig()
    if (!config.activa) throw new Error('Reemitir exige FACTURACION_ACTIVA=true con la configuración completa')
    return crearOrquestadorEmision({ saleor, siigo: crearClienteSiigo(config.siigo), config: config.siigo })
  }
  const informe = await reconciliar({ saleor, siigo, crearOrquestador, log: logCli }, opciones)
  process.stdout.write(`${formatearInforme(informe).join('\n')}\n`)
  if (informe.errorBusqueda || informe.planes.some((p) => p.ejecucion?.startsWith('fallo:'))) process.exitCode = 1
}

/** Un error de Saleor se resume por tipo/estado/códigos (sus mensajes GraphQL no se repiten). */
function resumen(err: unknown): string {
  if (err instanceof ErrorSaleor && err.tipo === 'graphql') return `saleor graphql ${err.status ?? ''} ${err.codigos.join(',')}`.trim()
  return err instanceof Error ? err.message : String(err)
}

main().catch((err: unknown) => {
  process.stderr.write(`reconciliar: ${resumen(err)}\n`)
  process.exitCode = 2
})
