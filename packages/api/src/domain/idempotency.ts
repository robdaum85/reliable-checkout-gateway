import crypto from 'node:crypto';
import type { PoolClient, Pool } from 'pg';
import { withTransaction } from '../db/client.js';

/**
 * Idempotência "insert-first": a PK decide qual requisição é dona da
 * execução. Concorrentes com a mesma key recebem 409 enquanto a dona está
 * em andamento e podem repetir depois para receber o replay persistido.
 */
export const IDEMPOTENCY_TTL_HOURS = Number(process.env.IDEMPOTENCY_TTL_HOURS ?? 24);
/** in_flight mais velho que isso indica uma execução interrompida. */
export const IDEMPOTENCY_STALE_SECONDS = Number(process.env.IDEMPOTENCY_STALE_SECONDS ?? 90);

export type IdempotencyOutcome =
  | { kind: 'proceed'; key: string }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'conflict' }
  | { kind: 'payload_mismatch' };

export function hashRequest(payload: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/** JSON canônico: a ordem das propriedades não altera o hash. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as any)[key])}`)
    .join(',')}}`;
}

export async function claim(
  db: Pool,
  args: { merchantId: string; endpoint: string; key: string; requestHash: string },
): Promise<IdempotencyOutcome> {
  const { merchantId, endpoint, key, requestHash } = args;

  // Expiração e novo claim formam uma única transação. Assim, duas chamadas
  // não podem observar a mesma key expirada e ambas se tornarem donas.
  return withTransaction(db, async (tx) => {
    await tx.query(
      `DELETE FROM idempotency_keys
        WHERE merchant_id=$1 AND endpoint=$2 AND key=$3
          AND expires_at <= now()
          AND (
            state='completed'
            OR locked_at < now() - ($4 || ' seconds')::interval
          )`,
      [merchantId, endpoint, key, IDEMPOTENCY_STALE_SECONDS],
    );

    const inserted = await tx.query(
      `INSERT INTO idempotency_keys
         (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
       VALUES ($1, $2, $3, $4, 'in_flight', now(), now() + ($5 || ' hours')::interval)
       ON CONFLICT (merchant_id, endpoint, key) DO UPDATE
         SET locked_at = now(),
             expires_at = now() + ($5 || ' hours')::interval
         WHERE idempotency_keys.state = 'in_flight'
           AND idempotency_keys.request_hash = EXCLUDED.request_hash
           AND idempotency_keys.locked_at < now() - ($6 || ' seconds')::interval
       RETURNING key`,
      [
        merchantId,
        endpoint,
        key,
        requestHash,
        IDEMPOTENCY_TTL_HOURS,
        IDEMPOTENCY_STALE_SECONDS,
      ],
    );

    if ((inserted.rowCount ?? 0) > 0) return { kind: 'proceed', key };

    const existing = await tx.query(
      `SELECT request_hash, state, response_status, response_body
         FROM idempotency_keys
        WHERE merchant_id=$1 AND endpoint=$2 AND key=$3`,
      [merchantId, endpoint, key],
    );

    const row = existing.rows[0];
    if (!row) return { kind: 'conflict' };
    if (row.request_hash !== requestHash) return { kind: 'payload_mismatch' };
    if (row.state === 'completed') {
      return { kind: 'replay', status: row.response_status, body: row.response_body };
    }
    return { kind: 'conflict' };
  });
}

/**
 * Respostas determinísticas são persistidas. Falhas transitórias liberam a
 * key para outra tentativa com a mesma intenção.
 */
export function isReplayable(status: number): boolean {
  if (status >= 200 && status < 300) return true;
  return status === 409 || status === 410 || status === 422;
}

export async function finish(
  client: PoolClient,
  args: {
    merchantId: string;
    endpoint: string;
    key: string;
    status: number;
    body: unknown;
    paymentId?: string;
  },
): Promise<void> {
  const { merchantId, endpoint, key, status, body, paymentId } = args;

  if (!isReplayable(status)) {
    await client.query(
      `DELETE FROM idempotency_keys WHERE merchant_id=$1 AND endpoint=$2 AND key=$3`,
      [merchantId, endpoint, key],
    );
    return;
  }

  // A retenção começa no desfecho, não no início da chamada ao provider.
  await client.query(
    `UPDATE idempotency_keys
        SET state='completed', response_status=$4, response_body=$5,
            payment_id=$6, completed_at=now(),
            expires_at=now() + ($7 || ' hours')::interval
      WHERE merchant_id=$1 AND endpoint=$2 AND key=$3`,
    [
      merchantId,
      endpoint,
      key,
      status,
      JSON.stringify(body),
      paymentId ?? null,
      IDEMPOTENCY_TTL_HOURS,
    ],
  );
}

/** Remove keys vencidas em lotes curtos, sem bloquear outros cleaners. */
export async function cleanupExpired(db: Pool, batchSize = 500): Promise<number> {
  const removed = await db.query(
    `DELETE FROM idempotency_keys
      WHERE ctid IN (
        SELECT ctid
         FROM idempotency_keys
         WHERE expires_at <= now()
           AND (
             state='completed'
             OR locked_at < now() - ($2 || ' seconds')::interval
           )
         ORDER BY expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
      )`,
    [batchSize, IDEMPOTENCY_STALE_SECONDS],
  );
  return removed.rowCount ?? 0;
}
