import type { FastifyBaseLogger, FastifyRequest } from 'fastify'
import { SaleorWebhookError, verifySaleorWebhook } from '@licona/webhook-utils'

/**
 * Verifica la firma JWS/RS256 de Saleor de un webhook (mismo patrón que los handlers de wompi; NO HMAC).
 * Devuelve `false` si no es válida, tras dejar el motivo en el log; el handler responde 401.
 */
export async function firmaValida(req: FastifyRequest, log: FastifyBaseLogger): Promise<boolean> {
  try {
    const inicioFirma = Date.now()
    await verifySaleorWebhook(
      (req as FastifyRequest & { rawBody?: string }).rawBody ?? '',
      req.headers['saleor-signature'] as string | undefined,
      process.env.SALEOR_API_URL ?? '',
    )
    log.info({ firmaMs: Date.now() - inicioFirma }, 'Firma verificada')
    return true
  } catch (e) {
    // `reason` distingue "clave rotada, se resuelve sola" de "alguien está probando suerte".
    if (e instanceof SaleorWebhookError) log.warn({ motivo: e.reason }, e.message)
    else log.warn({ error: String(e) }, 'Fallo inesperado verificando la firma de Saleor')
    return false
  }
}
