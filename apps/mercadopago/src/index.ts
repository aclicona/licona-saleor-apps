import Fastify, { type FastifyRequest } from 'fastify'
import { comprobarDerivaDesdeManifiesto } from '@licona/webhook-utils'
import { ErrorDeConfiguracion, cargarConfig, type ConfigPagos } from './config.js'
import { construirManifiesto } from './manifest.js'
import { conciliacionMercadoPago, manejadorNotificaciones, manejadoresSincronos } from './webhooks/sincronos.js'
import { RETRASO_INICIAL_MS, intervaloDeConciliacion, programarConciliacionPeriodica } from './lib/conciliacion-periodica.js'
import { RUTA_NOTIFICACIONES } from './webhooks/transaction-initialize.js'
import { manejadorListo, manejadorRegistro, manejadorSalud, seguimientoDeriva } from './lib/registro.js'
import { avisoNivelLogInvalido, opcionesServidor } from './lib/logging.js'

// Mismo arranque que apps/facturacion-siigo (logger con nivel, redact y genReqId; ver lib/logging.ts).
const app = Fastify(opcionesServidor())

const avisoNivel = avisoNivelLogInvalido()
if (avisoNivel) app.log.warn(avisoNivel)

// Config de Mercado Pago (B-430). Apagada arranca siempre; activa con algo
// ausente o inválido aborta el arranque. El mensaje lista nombres, no valores.
let config: ConfigPagos
try {
  config = cargarConfig()
} catch (err) {
  if (err instanceof ErrorDeConfiguracion) app.log.fatal({ variables: err.variables }, err.message)
  else app.log.fatal({ error: String(err) }, 'Fallo inesperado leyendo la configuración')
  process.exit(1)
}
if (!config.activa && config.aviso) app.log.warn(config.aviso)
app.log.info({ estado: config.activa ? 'interruptor_encendido' : 'apagada' }, 'Configuración de Mercado Pago cargada')

const APP_URL = (process.env.APP_URL ?? 'http://localhost:3004').replace(/\/$/, '')

app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  try {
    ;(req as FastifyRequest & { rawBody: string }).rawBody = body as string
    done(null, JSON.parse(body as string))
  } catch (err) {
    done(err as Error, undefined)
  }
})

app.get('/', async (_request, reply) => {
  reply.type('text/html')
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Mercado Pago</title>
  <style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#F4EFE6;color:#1A1613}
  .box{text-align:center;padding:2rem;border:1px solid #ccc;border-radius:8px;background:#fff}
  h1{margin:0 0 .5rem}p{margin:0;color:#666;font-size:.9rem}</style></head>
  <body><div class="box"><h1>Mercado Pago</h1><p>Pasarela de pagos (apagada)</p></div></body></html>`
})

app.get('/api/manifest', async () => construirManifiesto(APP_URL))

// Saleor hace POST del token aquí tras instalar la App (no se loguea el valor).
app.post('/api/register', manejadorRegistro)

// Healthcheck de vida (sin red, 200 siempre; B-2360): el de deploy.
app.get('/api/health', manejadorSalud)

// Healthcheck de cadena (config + Saleor + JWKS). 503 si algo falla.
app.get('/api/health/ready', manejadorListo)

// Los 6 webhooks síncronos de pago: firma JWS y respuesta fija «no disponible» (parte 1).
for (const [ruta, manejador] of Object.entries(manejadoresSincronos(config))) app.post(ruta, manejador)

// Notificaciones de Mercado Pago (parte 4): firma x-signature, consulta del pago y transactionEventReport.
// Apagada o sin token de Saleor responde 503 (Mercado Pago reintenta).
app.post(RUTA_NOTIFICACIONES, manejadorNotificaciones(config))

// Conciliación periódica (parte 5, B-2822): solo con la App encendida. Cierra preferencias vencidas sin pago,
// recupera pagos aprobados cuya notificación se perdió y resuelve reembolsos asíncronos. Cada
// MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS (15 por defecto; 0 = apagada). Ver lib/conciliacion*.ts y docs/.
const conciliacion = conciliacionMercadoPago(config)
function arrancarConciliacion(): void {
  if (!conciliacion) return
  const { minutos, aviso } = intervaloDeConciliacion()
  if (aviso) app.log.warn(aviso)
  if (minutos === 0) {
    app.log.warn('Conciliación periódica de Mercado Pago APAGADA (MERCADOPAGO_CONCILIACION_INTERVALO_MINUTOS=0)')
    return
  }
  const log = app.log.child({ webhook: 'conciliacion', disparador: 'timer' })
  // El temporizador es `unref()`: no retiene el proceso al cerrar. (No se usa `addHook('onClose')`: Fastify no admite
  // hooks nuevos una vez escuchando.)
  programarConciliacionPeriodica({
    conciliar: () => conciliacion.conciliar(log),
    registrada: conciliacion.registrada,
    intervaloMs: minutos * 60_000,
    retrasoInicialMs: RETRASO_INICIAL_MS,
    log,
  })
  app.log.info({ minutos }, 'Conciliación periódica de Mercado Pago ACTIVA')
}

const PORT = parseInt(process.env.PORT ?? '3004', 10)
app.listen({ port: PORT, host: '0.0.0.0' }, (err) => {
  if (err) { app.log.error(err); process.exit(1) }
  arrancarConciliacion()

  // B-406: si el manifiesto vivo ya no coincide con lo instalado, se grita en el log.
  void comprobarDerivaDesdeManifiesto({
    obtenerWebhooksManifiesto: async () => (await app.inject('/api/manifest')).json().webhooks,
    saleorApiUrl: process.env.SALEOR_API_URL ?? '',
    appToken: process.env.SALEOR_APP_TOKEN ?? '',
    log: app.log,
    seguimiento: seguimientoDeriva,
  })
})
