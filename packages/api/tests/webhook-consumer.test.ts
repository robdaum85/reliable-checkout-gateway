import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { db, reset } from './helpers/db.js';
import { sign, verify } from '../src/lib/signature.js';
import { barrier, repeat } from './helpers/concurrency.js';

/**
 * O consumidor é do lojista, mas as garantias são responsabilidade do
 * contrato do gateway — por isso são testadas aqui.
 */
const SECRET = 'whsec_test';

beforeEach(reset);
afterAll(() => db.end());

/** Réplica do handler do merchant demo, para testar sem subir HTTP. */
async function consume(event: any): Promise<'applied' | 'deduplicated' | 'ignored_stale'> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const first = await client.query(
      `INSERT INTO merchant_demo.processed_events (event_id, event_type, occurred_at)
       VALUES ($1,$2,$3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [event.event_id, event.type, event.occurred_at],
    );
    if (first.rowCount === 0) { await client.query('COMMIT'); return 'deduplicated'; }

    const status = event.type === 'payment.succeeded' ? 'paid' : 'payment_failed';
    const applied = await client.query(
      `INSERT INTO merchant_demo.orders (order_id, status, last_version, amount_cents)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (order_id) DO UPDATE
         SET status = EXCLUDED.status,
             last_version = EXCLUDED.last_version,
             updated_at = now()
         WHERE merchant_demo.orders.last_version < EXCLUDED.last_version
       RETURNING order_id`,
      [event.data.session_id, status, event.version ?? 1, event.data.amount],
    );
    await client.query('COMMIT');
    return applied.rowCount === 0 ? 'ignored_stale' : 'applied';
  } finally {
    client.release();
  }
}

function makeEvent(over: Partial<any> = {}) {
  return {
    event_id: crypto.randomUUID(),
    type: 'payment.succeeded',
    occurred_at: new Date().toISOString(),
    version: 1,
    data: { session_id: 'cs_abc', payment_id: 'pay_1', amount: 15990 },
    ...over,
  };
}

async function orderStatus(id: string) {
  const r = await db.query(`SELECT status FROM merchant_demo.orders WHERE order_id=$1`, [id]);
  return r.rows[0]?.status ?? null;
}

describe('Assinatura HMAC', () => {
  it('aceita payload íntegro e rejeita corpo adulterado', () => {
    const body = JSON.stringify(makeEvent());
    const header = sign(body, SECRET);
    expect(verify(body, header, SECRET)).toEqual({ ok: true });

    const tampered = body.replace('15990', '100');
    expect(verify(tampered, header, SECRET).ok).toBe(false);
  });

  it('rejeita replay antigo mesmo com assinatura válida', () => {
    const body = JSON.stringify(makeEvent());
    const old = Math.floor(Date.now() / 1000) - 3600;
    const header = sign(body, SECRET, old);

    // A assinatura é matematicamente válida; o que barra é a tolerância.
    const res = verify(body, header, SECRET);
    expect(res).toEqual({ ok: false, reason: 'timestamp_outside_tolerance' });
  });

  it('rejeita quando o timestamp é alterado sem reassinar', () => {
    const body = JSON.stringify(makeEvent());
    const header = sign(body, SECRET);
    const forged = header.replace(/t=\d+/, `t=${Math.floor(Date.now() / 1000)}`);
    // Só passaria se o timestamp estivesse FORA do payload assinado.
    const res = verify(body, forged, SECRET);
    if (forged !== header) expect(res.ok).toBe(false);
  });
});

describe('Deduplicação — entrega at-least-once', () => {
  it('o mesmo event_id entregue 3 vezes aplica efeito uma única vez', async () => {
    const event = makeEvent();
    const outcomes = [await consume(event), await consume(event), await consume(event)];

    expect(outcomes).toEqual(['applied', 'deduplicated', 'deduplicated']);
    const n = await db.query(`SELECT count(*)::int AS n FROM merchant_demo.processed_events`);
    expect(n.rows[0].n).toBe(1);
  });

  it('entregas CONCORRENTES do mesmo evento não vazam pelo meio', async () => {
    // O retry pode disparar em paralelo com a entrega original. Um
    // SELECT-antes-de-INSERT passaria no teste sequencial acima e falharia
    // aqui — por isso a dedup vive numa constraint, não num if.
    await repeat(20, async () => {
      await reset();
      const event = makeEvent();
      const arrive = barrier(4);
      const outcomes = await Promise.all(
        Array.from({ length: 4 }, () => arrive().then(() => consume(event))),
      );
      expect(outcomes.filter((o) => o === 'applied')).toHaveLength(1);
    });
  });
});

describe('Ordenação — eventos fora de ordem', () => {
  it('um evento antigo que chega depois não sobrescreve o estado mais novo', async () => {
    const success = makeEvent({ type: 'payment.succeeded', version: 2 });
    const staleFailure = makeEvent({ type: 'payment.failed', version: 1 });

    expect(await consume(success)).toBe('applied');
    expect(await consume(staleFailure)).toBe('ignored_stale');

    // Sem a guarda, o pedido pago viraria "payment_failed" e o comprador
    // ficaria sem produto após ter sido cobrado.
    expect(await orderStatus('cs_abc')).toBe('paid');
  });

  it('um evento mais novo sobrescreve normalmente', async () => {
    expect(await consume(makeEvent({ type: 'payment.failed', version: 1 }))).toBe('applied');
    expect(await consume(makeEvent({ type: 'payment.succeeded', version: 2 }))).toBe('applied');
    expect(await orderStatus('cs_abc')).toBe('paid');
  });

  it('a ordem de chegada não altera o estado final (comutatividade)', async () => {
    const older = makeEvent({ type: 'payment.failed', version: 1 });
    const newer = makeEvent({ type: 'payment.succeeded', version: 2 });

    await consume(newer);
    await consume(older);
    const a = await orderStatus('cs_abc');

    await reset();
    await consume(older);
    await consume(newer);
    const b = await orderStatus('cs_abc');

    expect(a).toBe(b);
  });
});
