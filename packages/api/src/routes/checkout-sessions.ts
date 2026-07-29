import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

const TTL_MINUTES = Number(process.env.SESSION_TTL_MINUTES ?? 30);

const createSessionSchema = z.object({
  merchant_id: z.string().min(1),
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  order_id: z.string().min(1),
  success_url: z.string().url(),
});

export function registerSessionRoutes(app: FastifyInstance, db: Pool) {
  app.post('/v1/checkout-sessions', async (req, reply) => {
    const parsed = createSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_error', issues: parsed.error.flatten() });
    }
    const b = parsed.data;
    const id = `cs_${crypto.randomUUID()}`;
    const r = await db.query(
      `INSERT INTO checkout_sessions
         (id, merchant_id, amount_cents, currency, order_id, success_url, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' minutes')::interval)
       RETURNING id, status, expires_at`,
      [id, b.merchant_id, b.amount, b.currency, b.order_id, b.success_url, TTL_MINUTES],
    );
    const s = r.rows[0];
    return reply.code(201).send({
      session_id: s.id,
      checkout_url: `/checkout/${s.id}`,
      status: s.status,
      expires_at: s.expires_at,
    });
  });

  app.get('/v1/checkout-sessions/:id', async (req, reply) => {
    const { id } = req.params as any;
    const r = await db.query(
      `SELECT s.id, s.merchant_id, s.amount_cents, s.currency, s.order_id,
              s.success_url, s.status, s.expires_at,
              (s.expires_at <= now()) AS is_expired,
              m.allowed_origins
         FROM checkout_sessions s
         JOIN merchants m ON m.id = s.merchant_id
        WHERE s.id = $1`,
      [id],
    );
    if (r.rowCount === 0) return reply.code(404).send({ error: 'session_not_found' });
    const s = r.rows[0];
    return reply.send({
      session_id: s.id,
      merchant_id: s.merchant_id,
      amount: Number(s.amount_cents),
      currency: s.currency,
      order_id: s.order_id,
      success_url: s.success_url,
      // status derivado: uma sessão vencida é 'expired' para quem lê,
      // mesmo antes de o UPDATE preguiçoso acontecer
      status: s.status === 'open' && s.is_expired ? 'expired' : s.status,
      expires_at: s.expires_at,
      // origens autorizadas a embarcar: o checkout usa como targetOrigin
      // do postMessage. Não expõe segredo — são domínios públicos do lojista.
      embed_origins: s.allowed_origins,
    });
  });

  /**
   * Retomada após refresh. O checkout perdeu os dados do cartão e NÃO pode
   * reenviar o POST — consulta o desfecho em vez de tentar reconstruí-lo.
   * Devolve o pagamento mais recente da sessão, ou null.
   */
  app.get('/v1/checkout-sessions/:id/payment', async (req, reply) => {
    const { id } = req.params as any;
    const r = await db.query(
      `SELECT id, status, failure_reason
         FROM payments
        WHERE session_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [id],
    );
    return reply.send(r.rows[0] ?? null);
  });
}
