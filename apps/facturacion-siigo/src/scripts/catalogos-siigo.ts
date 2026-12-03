/**
 * Lista los catálogos de la cuenta de Siigo para configurar la App (B-440 parte 4, B-2816).
 * Solo lectura. Lógica en `lib/catalogos-siigo.ts`.
 *
 *   pnpm --filter @licona/app-facturacion-siigo catalogos-siigo
 *   (en la imagen: node dist/scripts/catalogos-siigo.js)
 *
 * Entorno: SIIGO_USERNAME, SIIGO_ACCESS_KEY, SIIGO_PARTNER_ID y opcional SIIGO_API_URL.
 * Imprime solo ids, códigos y nombres: nunca credenciales, tokens ni cabeceras.
 */
import { credencialesSiigoDesdeEntorno } from '../config.js'
import { listarCatalogos } from '../lib/catalogos-siigo.js'
import { crearClienteSiigo } from '../providers/siigo/cliente.js'

async function main(): Promise<void> {
  const siigo = crearClienteSiigo(credencialesSiigoDesdeEntorno())
  process.stdout.write(`${(await listarCatalogos(siigo)).join('\n')}\n`)
}

main().catch((err: unknown) => {
  process.stderr.write(`catalogos-siigo: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 2
})
