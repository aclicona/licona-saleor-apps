import type { FastifyReply, FastifyRequest } from 'fastify'
import { crearSeguimientoDeriva, resumirDeriva, verificarCadena, type SeguimientoDeriva } from '@licona/webhook-utils'

/**
 * `POST /api/register` — Saleor entrega aquí el token tras instalar la App.
 *
 * Copia de `apps/envios/src/lib/registro.ts` (B-440 y B-430): la historia de abajo es la
 * de envios y wompi, y se conserva porque explica por qué el token no se loguea.
 *
 * Vivía en línea dentro de `index.ts` y **escribía el token entero en el log**
 * (`app.log.info({ msg: 'App registered — copy token to .env', token: auth_token })`),
 * con el pretexto de facilitar el desarrollo local. Un token en un log retenido
 * es una credencial válida a la vista de cualquiera con acceso de lectura al
 * panel de despliegue, y los logs de desarrollo acaban en el mismo agregador
 * que los de producción.
 *
 * Se registra el **evento** y el **origen** —que es lo que sirve para
 * diagnosticar ("¿me llegó el token?", "¿de qué Saleor?")— y la longitud, que
 * permite distinguir "llegó vacío" de "llegó" sin revelar el valor. Mismo
 * patrón, campo por campo, que `apps/wompi/src/lib/registro.ts`.
 *
 * Responder 200 no es opcional: si esta respuesta falla, Saleor borra la App
 * entera y revierte la instalación (fork: `saleor/app/installation_utils.py`
 * líneas 302-306, `app.delete()` en el `except`).
 *
 * Está en su propio módulo, y no en `index.ts`, porque `index.ts` llama a
 * `app.listen()` al importarse: en línea no había forma de probar qué escribe
 * en el log sin levantar un servidor.
 */
export async function manejadorRegistro(req: FastifyRequest, reply: FastifyReply) {
  const { auth_token } = (req.body ?? {}) as { auth_token?: string }
  if (!auth_token) return reply.status(400).send({ error: 'Missing auth_token' })

  req.log.info(
    {
      dominioSaleor: req.headers['saleor-domain'] ?? null,
      apiUrlSaleor: req.headers['saleor-api-url'] ?? null,
      longitudToken: auth_token.length,
    },
    'Saleor registró la App y entregó el token. El valor NO se escribe en el log: ' +
      'tomarlo del aprovisionamiento y ponerlo en SALEOR_APP_TOKEN',
  )

  return reply.status(200).send({ success: true })
}

/** Estado de deriva del manifiesto (B-406); lo escribe el arranque, lo lee `/api/health/ready`. */
export const seguimientoDeriva = crearSeguimientoDeriva()

/**
 * Healthcheck de VIDA (`GET /api/health`, B-2360). Sin red: solo lee el entorno
 * y el estado de deriva. Mismo contrato que el de app-wompi.
 *
 * Devuelve **200 siempre**, también sin `SALEOR_APP_TOKEN` o con deriva
 * (`status:'degraded'`): el token solo existe DESPUÉS de instalar la App, y la
 * instalación exige que la App ya esté viva. Si el healthcheck de deploy fuera
 * `/api/health/ready` (503 sin token), una tienda nueva nunca arrancaría la App
 * y el token no llegaría jamás. Quien quiera alertar mira `registered`/`status`.
 * `desconocido` (consulta a Saleor fallida) NO degrada: no sabemos que haya deriva.
 */
export function crearManejadorSalud(seguimiento: SeguimientoDeriva = seguimientoDeriva) {
  return async function manejadorSalud() {
    const registered = Boolean(process.env.SALEOR_APP_TOKEN?.trim())
    const d = seguimiento.obtener()
    const conDeriva = d.estado === 'deriva'
    return {
      status: registered && !conDeriva ? 'ok' : 'degraded',
      registered,
      deriva: {
        estado: d.estado,
        ...(conDeriva ? { detalle: resumirDeriva(d.deriva ?? []) } : {}),
        ...(d.estado === 'desconocido' ? { detalle: `no se pudo consultar a Saleor: ${d.motivo ?? 'sin detalle'}` } : {}),
      },
    }
  }
}

export const manejadorSalud = crearManejadorSalud()

/**
 * Healthcheck de cadena (`GET /api/health/ready`): config presente, Saleor
 * alcanzable y JWKS descargable. **503** si falla cualquier eslabón, con el
 * detalle de cuál. Hace red (con timeout): para monitoreo/alertas, no como
 * liveness probe del orquestador. `fetchFn` se inyecta para probarlo con dobles.
 */
export function crearManejadorListo(fetchFn?: typeof fetch, seguimiento: SeguimientoDeriva = seguimientoDeriva) {
  return async function manejadorListo(_req: FastifyRequest, reply: FastifyReply) {
    const faltantes = ['SALEOR_API_URL', 'SALEOR_APP_TOKEN'].filter((n) => !process.env[n]?.trim())
    const resultado = await verificarCadena({
      saleorApiUrl: process.env.SALEOR_API_URL ?? '',
      variablesFaltantes: faltantes,
      fetchFn,
      deriva: seguimiento.obtener(),
    })
    return reply.status(resultado.ok ? 200 : 503).send({ status: resultado.ok ? 'ok' : 'unavailable', ...resultado })
  }
}

export const manejadorListo = crearManejadorListo()
