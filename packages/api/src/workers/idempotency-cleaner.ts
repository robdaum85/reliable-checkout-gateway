import type { Pool } from 'pg';
import { cleanupExpired } from '../domain/idempotency.js';

const CLEANUP_BATCH_SIZE = Number(process.env.IDEMPOTENCY_CLEANUP_BATCH_SIZE ?? 500);
const CLEANUP_INTERVAL_MS = Number(process.env.IDEMPOTENCY_CLEANUP_INTERVAL_MS ?? 60_000);

export async function cleanupIdempotencyBatch(db: Pool): Promise<number> {
  return cleanupExpired(db, CLEANUP_BATCH_SIZE);
}

export function startIdempotencyCleaner(
  db: Pool,
  intervalMs = CLEANUP_INTERVAL_MS,
): NodeJS.Timeout {
  return setInterval(() => {
    cleanupIdempotencyBatch(db).catch((error) =>
      console.error('[idempotency-cleanup]', error),
    );
  }, intervalMs);
}
