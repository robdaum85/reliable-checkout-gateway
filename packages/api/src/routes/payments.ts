import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createPayment } from '../domain/payments.js';
import { stableStringify } from '../domain/idempotency.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createPaymentSchema = z.object({
  session_id: z.string().min(1),
  card_number: z.string().min(13),
  holder_name: z.string().min(1),
  exp: z.string().regex(/^\d{2}\/\d{2}$/),
});

export function registerPaymentRoutes(app: FastifyInstance, db: Pool) {
  app.post('/v1/payments', async (req, reply) => {
    const parsed = createPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_error', issues: parsed.error.flatten() });
    }

    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !UUID_RE.test(key)) {
      return reply.code(400).send({
        error: 'idempotency_key_required',
        message: 'Header Idempotency-Key obrigatório, no formato UUID.',
      });
    }

    const body = parsed.data;
    // merchant_id vem da sessão, nunca do corpo da requisição — o frontend
    // do checkout roda dentro do iframe do lojista e não é fonte confiável.
    const s = await db.query(
      `SELECT merchant_id FROM checkout_sessions WHERE id = $1`, [body.session_id],
    );
    if (s.rowCount === 0) return reply.code(404).send({ error: 'session_not_found' });

    const result = await createPayment(db, {
      merchantId: s.rows[0].merchant_id,
      idempotencyKey: key,
      body: {
        session_id: body.session_id,
        card_number: String(body.card_number ?? '').replace(/\s/g, ''),
        holder_name: body.holder_name,
        exp: body.exp,
      },
    });
    req.log.info({
      event: 'payment_result',
      payment_id: result.body.id ?? null,
      session_id: body.session_id,
      merchant_id: s.rows[0].merchant_id,
      payment_status: result.body.status ?? result.body.error ?? 'unknown',
      http_status: result.status,
    }, 'payment processed');
    if (result.status === 409 && result.body.error === 'request_in_progress') {
      reply.header('retry-after', '1');
    }
    // Serialização canônica em toda resposta do domínio: a primeira chamada
    // e o replay vindo de JSONB produzem os mesmos bytes, não apenas JSON
    // estruturalmente equivalente.
    return reply
      .code(result.status)
      .type('application/json')
      .send(stableStringify(result.body));
  });

  app.get('/v1/payments/:id', async (req, reply) => {
    const { id } = req.params as any;
    const r = await db.query(
      `SELECT id, session_id, status, amount_cents, failure_reason FROM payments WHERE id=$1`, [id],
    );
    if (r.rowCount === 0) return reply.code(404).send({ error: 'payment_not_found' });
    return reply.send(r.rows[0]);
  });
}
