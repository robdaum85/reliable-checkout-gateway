import type { Pool } from 'pg';
import { withTransaction } from '../db/client.js';
import { sign } from '../lib/signature.js';

const MAX_ATTEMPTS = Number(process.env.WEBHOOK_MAX_ATTEMPTS ?? 5);
const BASE_DELAY_MS = 1_000;

/**
 * Worker de entrega. Roda em processo (poll no banco) — escolha justificada
 * no README: BullMQ resolveria o mesmo problema mas adiciona Redis ao
 * docker-compose sem mudar nenhuma garantia, já que a durabilidade vem da
 * tabela outbox e não do broker.
 *
 * O SELECT ... FOR UPDATE SKIP LOCKED torna o worker seguro com N réplicas:
 * cada uma pega lotes disjuntos sem coordenação externa.
 */
export async function dispatchBatch(db: Pool, batchSize = 10): Promise<number> {
  const claimed = await withTransaction(db, async (tx) => {
    const res = await tx.query(
      `SELECT event_id, merchant_id, event_type, payload, occurred_at, attempts
         FROM webhook_outbox
        WHERE status IN ('pending','delivering') AND next_attempt_at <= now()
        ORDER BY next_attempt_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    if (res.rowCount === 0) return [];
    await tx.query(
      `UPDATE webhook_outbox SET status='delivering'
        WHERE event_id = ANY($1::uuid[])`,
      [res.rows.map((r) => r.event_id)],
    );
    return res.rows;
  });

  for (const event of claimed) {
    await deliver(db, event);
  }
  return claimed.length;
}

async function deliver(db: Pool, event: any): Promise<void> {
  const m = await db.query(
    `SELECT webhook_url, webhook_secret FROM merchants WHERE id = $1`,
    [event.merchant_id],
  );
  const merchant = m.rows[0];

  const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
  const body = JSON.stringify({
    event_id: event.event_id,
    type: event.event_type,
    occurred_at: new Date(event.occurred_at).toISOString(),
    version: payload.version ?? 1,
    data: payload,
  });

  const attempts = event.attempts + 1;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = await fetch(merchant.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pagflux-signature': sign(body, merchant.webhook_secret),
        'x-pagflux-event-id': event.event_id,
      },
      body,
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    if (res.ok) {
      await db.query(
        `UPDATE webhook_outbox
            SET status='delivered', attempts=$2, delivered_at=now(), last_error=NULL
          WHERE event_id=$1`,
        [event.event_id, attempts],
      );
      return;
    }
    await scheduleRetry(db, event.event_id, attempts, `http_${res.status}`);
  } catch (err: any) {
    await scheduleRetry(db, event.event_id, attempts, err?.name ?? 'network_error');
  }
}

async function scheduleRetry(db: Pool, eventId: string, attempts: number, reason: string) {
  if (attempts >= MAX_ATTEMPTS) {
    // 'dead' e não 'delivered': fica visível para inspeção e reenvio manual.
    // Descartar silenciosamente um evento de pagamento aprovado seria
    // perder dinheiro do lojista sem rastro.
    await db.query(
      `UPDATE webhook_outbox SET status='dead', attempts=$2, last_error=$3 WHERE event_id=$1`,
      [eventId, attempts, reason],
    );
    return;
  }
  // Backoff exponencial + jitter, para não sincronizar N retentativas
  // no mesmo instante quando o endpoint do lojista voltar do ar.
  const delayMs = BASE_DELAY_MS * 2 ** (attempts - 1) * (0.5 + Math.random());
  await db.query(
    `UPDATE webhook_outbox
        SET status='pending', attempts=$2, last_error=$3,
            next_attempt_at = now() + ($4 || ' milliseconds')::interval
      WHERE event_id=$1`,
    [eventId, attempts, reason, Math.round(delayMs)],
  );
}

export function startWebhookDispatcher(db: Pool, intervalMs = 500): NodeJS.Timeout {
  return setInterval(() => {
    dispatchBatch(db).catch((e) => console.error('[webhooks]', e));
  }, intervalMs);
}
