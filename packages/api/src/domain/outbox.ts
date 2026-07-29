import crypto from 'node:crypto';
import type { PoolClient } from 'pg';

/**
 * Enfileira um evento na MESMA transação da mudança de estado.
 * Nunca chame isto fora de uma transação de negócio — é o ponto inteiro
 * do padrão outbox.
 */
export async function enqueueWebhook(
  tx: PoolClient,
  args: { merchantId: string; eventType: string; payload: Record<string, unknown> },
): Promise<string> {
  const eventId = crypto.randomUUID();
  await tx.query(
    `INSERT INTO webhook_outbox (event_id, merchant_id, event_type, payload, occurred_at)
     VALUES ($1, $2, $3, $4, now())`,
    [eventId, args.merchantId, args.eventType, JSON.stringify({ ...args.payload })],
  );
  return eventId;
}
