import type { Express, Request, Response } from 'express';
import type { Pool } from 'pg';
import { verify } from './signature.js';

const SECRET = process.env.PAGFLUX_WEBHOOK_SECRET ?? 'whsec_demo';

/**
 * Consumidor de webhook do lojista. Trata a entrega como at-least-once e
 * possivelmente FORA DE ORDEM, que é o contrato real de qualquer gateway.
 *
 * Duas defesas independentes:
 *   1. dedup por event_id  → o mesmo evento entregue 3x tem efeito 1x
 *   2. guarda de ordenação → evento antigo nunca sobrescreve estado novo
 *
 * A (2) não é redundante com a (1): eventos DIFERENTES podem chegar
 * invertidos. Um payment.failed de uma tentativa anterior, atrasado por
 * retry, não pode reprovar um pedido já pago.
 */
export function registerWebhookEndpoint(app: Express, db: Pool) {
  app.post(
    '/webhooks/pagflux',
    // corpo CRU: o HMAC foi calculado sobre os bytes exatos. Reserializar
    // JSON muda espaçamento/ordem e quebra a verificação.
    (req, _res, next) => next(),
    async (req: Request, res: Response) => {
      const raw = (req as any).rawBody as string;
      const header = req.header('x-pagflux-signature') ?? '';

      const check = verify(raw, header, SECRET);
      if (!check.ok) {
        return res.status(400).json({ error: 'invalid_signature', reason: check.reason });
      }

      const event = JSON.parse(raw);
      const client = await db.connect();
      try {
        await client.query('BEGIN');

        // Dedup persistida. A constraint faz o trabalho: se já existe,
        // rowCount = 0 e não aplicamos efeito nenhum.
        const first = await client.query(
          `INSERT INTO merchant_demo.processed_events (event_id, event_type, occurred_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [event.event_id, event.type, event.occurred_at],
        );

        if (first.rowCount === 0) {
          await client.query('COMMIT');
          // 200 e não 409: para a PagFlux, duplicata processada é sucesso.
          // Devolver erro faria o retry insistir em algo já resolvido.
          return res.json({ ok: true, deduplicated: true });
        }

        const status = event.type === 'payment.succeeded' ? 'paid' : 'payment_failed';

        // A guarda de ordenação vive no WHERE, não em um if do Node —
        // assim continua correta com requisições concorrentes.
        await client.query(
          `INSERT INTO merchant_demo.orders
             (order_id, status, last_version, amount_cents, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (order_id) DO UPDATE
             SET status = EXCLUDED.status,
                 last_version = EXCLUDED.last_version,
                 amount_cents = EXCLUDED.amount_cents,
                 updated_at = now()
             WHERE merchant_demo.orders.last_version < EXCLUDED.last_version`,
          [event.data.session_id, status, event.version ?? 1, event.data.amount],
        );

        await client.query('COMMIT');
        return res.json({ ok: true });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // 500 é proposital: queremos que a PagFlux reentregue.
        return res.status(500).json({ error: 'processing_failed' });
      } finally {
        client.release();
      }
    },
  );
}
