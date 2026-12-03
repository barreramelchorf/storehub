import type { FastifyInstance } from 'fastify'

export async function webhookRoutes(app: FastifyInstance) {
  app.post('/api/webhooks/mercadopago', async (request, reply) => {
    const { type, data } = request.body as { type?: string; data?: { id?: string } }

    if (type !== 'payment' || !data?.id) {
      return reply.code(200).send({ ok: true, ignored: true })
    }

    // Containment for SEC-006: approved payments need manual reconciliation until
    // provider verification, durable idempotency, and valid sale items are implemented.
    request.log.warn(
      { paymentId: data.id },
      '[webhook/mp] Payment received while processing is disabled; manual reconciliation required',
    )
    return reply.code(200).send({
      ok: true,
      reconciliationRequired: true,
      code: 'PAYMENT_RECONCILIATION_REQUIRED',
    })
  })
}
