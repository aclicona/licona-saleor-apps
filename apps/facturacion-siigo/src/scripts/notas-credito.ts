/**
 * CLI de notas crédito pendientes (B-3205). Lógica en `lib/gestionar-notas.ts`.
 *
 *   node dist/scripts/notas-credito.js                  # lista las pendientes (no cambia nada)
 *   node dist/scripts/notas-credito.js --hecha 1234     # marca la del pedido #1234 como hecha
 *   (en local: pnpm --filter @licona/app-facturacion-siigo notas-credito [...])
 *
 * Opciones: --hecha <pedido>, --desde yyyy-MM-dd (hace 90 días). Salida: 0 bien, 1 el pedido
 * no admite la marca, 2 uso/config. Entorno: SALEOR_API_URL y SALEOR_APP_TOKEN. No imprime credenciales.
 */
import { listarPendientes, marcarNotaHecha, parsearArgumentosNotas } from '../lib/gestionar-notas.js'
import { ErrorSaleor, clienteSaleorDesdeEntorno } from '../lib/saleor-client.js'

async function main(): Promise<void> {
  const opciones = parsearArgumentosNotas(process.argv.slice(2), new Date())
  const deps = { saleor: clienteSaleorDesdeEntorno() }
  if (opciones.hecha !== null) {
    const r = await marcarNotaHecha(deps, opciones.hecha)
    process.stdout.write(`${r.texto}\n`)
    if (!r.ok) process.exitCode = 1
    return
  }
  process.stdout.write(`${(await listarPendientes(deps, opciones.desde)).join('\n')}\n`)
}

function resumen(err: unknown): string {
  if (err instanceof ErrorSaleor && err.tipo === 'graphql') return `saleor graphql ${err.status ?? ''} ${err.codigos.join(',')}`.trim()
  return err instanceof Error ? err.message : String(err)
}

main().catch((err: unknown) => {
  process.stderr.write(`notas-credito: ${resumen(err)}\n`)
  process.exitCode = 2
})
