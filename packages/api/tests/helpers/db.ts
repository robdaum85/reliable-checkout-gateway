import crypto from 'node:crypto';
import { createPool } from '../../src/db/client.js';

export const db = await createPool();

/**
 * Estado limpo entre testes. TRUNCATE ... CASCADE em vez de recriar o
 * schema: é ordens de grandeza mais rápido, e velocidade importa quando
 * cada teste de corrida roda 20 iterações.
 */
export async function reset(): Promise<void> {
  await db.query(`
    TRUNCATE payments, idempotency_keys, webhook_outbox, checkout_sessions,
             merchant_demo.processed_events, merchant_demo.orders
    RESTART IDENTITY CASCADE
  `);
  await db.query(
    `INSERT INTO merchants (id, name, webhook_url, webhook_secret, allowed_origins)
     VALUES ('mrc_123', 'Loja Teste', 'http://localhost:3000/webhooks/pagflux',
             'whsec_test', ARRAY['http://localhost:3000'])
     ON CONFLICT (id) DO NOTHING`,
  );
}

export async function seedSession(opts: { expiresInSeconds?: number } = {}): Promise<string> {
  const id = `cs_${crypto.randomUUID()}`;
  await db.query(
    `INSERT INTO checkout_sessions
       (id, merchant_id, amount_cents, currency, order_id, success_url, expires_at)
     VALUES ($1, 'mrc_123', 15990, 'BRL', $2, 'http://localhost:3000/obrigado',
             now() + ($3 || ' seconds')::interval)`,
    [id, `pedido-${id}`, opts.expiresInSeconds ?? 1800],
  );
  return id;
}

export const CARDS = {
  approve: '4242424242424242',
  decline: '4000000000000002',
  slow: '4000000000009995',
  failAfterApproval: '4000000000000119',
};

export function payload(sessionId: string, card = CARDS.approve) {
  return { session_id: sessionId, card_number: card, holder_name: 'Fulano', exp: '12/30' };
}

export async function countPayments(sessionId: string, status?: string): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM payments
      WHERE session_id = $1 AND ($2::text IS NULL OR status = $2)`,
    [sessionId, status ?? null],
  );
  return r.rows[0].n;
}

export async function outboxEvents(sessionId: string) {
  const r = await db.query(
    `SELECT event_id, event_type, occurred_at, payload
       FROM webhook_outbox
      WHERE payload->>'session_id' = $1
      ORDER BY occurred_at`,
    [sessionId],
  );
  return r.rows;
}
