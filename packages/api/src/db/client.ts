import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
const { Pool } = pg;

const schemaSql = fs.readFileSync(
  path.resolve(process.cwd(), 'src/db/schema.sql'),
  'utf8',
);

export async function createPool(): Promise<pg.Pool> {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX ?? 10),
    // Fail fast se o pool esgotar, em vez de enfileirar indefinidamente.
    connectionTimeoutMillis: 5_000,
  });
  await pool.query(schemaSql);
  return pool;
}

/** Transação com rollback garantido e cliente sempre devolvido ao pool. */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
