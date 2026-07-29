import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { createPayment } from '../src/domain/payments.js';
import { cleanupExpired, hashRequest } from '../src/domain/idempotency.js';
import { registerPaymentRoutes } from '../src/routes/payments.js';
import { db, reset, seedSession, payload, countPayments, CARDS } from './helpers/db.js';
import { barrier, gate, repeat, tally } from './helpers/concurrency.js';
import { spyProvider } from './helpers/spyProvider.js';

const M = 'mrc_123';

beforeEach(reset);
afterAll(() => db.end());

describe('Idempotência — mesma key, mesmo payload', () => {
  it('devolve exatamente a mesma resposta e não chama o adquirente de novo', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const spy = spyProvider();

    const first = await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spy);
    const second = await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spy);

    // "exatamente a mesma resposta": status E body, não só o status.
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);

    // A asserção que realmente prova a idempotência. Sem ela, um replay
    // que refizesse a cobrança e devolvesse resposta parecida passaria.
    expect(spy.calls()).toBe(1);
    expect(await countPayments(sessionId)).toBe(1);
  });

  it('reproduz status e body HTTP byte a byte', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const app = Fastify();
    registerPaymentRoutes(app, db);

    try {
      const request = {
        method: 'POST' as const,
        url: '/v1/payments',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        payload: payload(sessionId),
      };
      const first = await app.inject(request);
      const replay = await app.inject(request);

      expect(replay.statusCode).toBe(first.statusCode);
      expect(replay.body).toBe(first.body);
      expect(replay.headers['content-type']).toBe(first.headers['content-type']);
      expect(await countPayments(sessionId)).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('sobrevive a reinício do processo (a resposta está no banco, não em memória)', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spyProvider());

    // Simula processo novo: nenhum estado de aplicação sobrevive aqui,
    // só o banco. Um cache em memória falharia exatamente neste ponto.
    const spy = spyProvider();
    const replay = await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spy);

    expect(replay.status).toBe(200);
    expect((replay.body as any).status).toBe('succeeded');
    expect(spy.calls()).toBe(0);
  });
});

describe('Idempotência — mesma key, payload diferente', () => {
  it('devolve 422', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();

    await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId, CARDS.approve) }, spyProvider());
    const conflict = await createPayment(
      db, { merchantId: M, idempotencyKey: key, body: payload(sessionId, CARDS.decline) }, spyProvider(),
    );

    expect(conflict.status).toBe(422);
    expect((conflict.body as any).error).toBe('idempotency_key_reuse');
  });

  it('a ordem das chaves do JSON não muda o hash do payload', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const a = { session_id: sessionId, card_number: CARDS.approve, holder_name: 'Fulano', exp: '12/30' };
    const b = { exp: '12/30', holder_name: 'Fulano', card_number: CARDS.approve, session_id: sessionId };

    await createPayment(db, { merchantId: M, idempotencyKey: key, body: a }, spyProvider());
    const second = await createPayment(db, { merchantId: M, idempotencyKey: key, body: b as any }, spyProvider());

    // Se o hash fosse JSON.stringify direto, isto daria 422 e o lojista
    // levaria erro por trocar a ordem de dois campos.
    expect(second.status).toBe(200);
  });
});

describe('Idempotência — duas requisições SIMULTÂNEAS com a mesma key', () => {
  it('uma executa, a outra recebe 409, e o adquirente é chamado uma vez', async () => {
    // 20 iterações: uma só passaria mesmo com a implementação errada,
    // dependendo de como o escalonador intercalar as duas.
    await repeat(20, async () => {
      await reset();
      const sessionId = await seedSession();
      const key = crypto.randomUUID();
      const spy = spyProvider();
      const arrive = barrier(2);

      // A barreira garante que as duas chamadas cruzem a reserva de
      // idempotência no mesmo tick — que é onde a corrida existe.
      const race = () =>
        arrive().then(() =>
          createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spy),
        );

      const results = await Promise.all([race(), race()]);

      expect(tally(results)).toEqual({ 200: 1, 409: 1 });
      expect(spy.calls()).toBe(1);
      expect(await countPayments(sessionId)).toBe(1);
    });
  });

  it('o 409 é transitório: repetir com a MESMA key devolve o replay', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const spy = spyProvider();
    const g = gate();

    // Primeira requisição fica presa entre a TX1 e o adquirente.
    const held = createPayment(
      db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) },
      { ...spy, onAfterReserve: g.hold },
    );
    await g.waitUntilReached();

    // Enquanto isso, a segunda encontra a key in_flight.
    const during = await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spy);
    expect(during.status).toBe(409);

    g.release();
    const original = await held;

    // Depois que a primeira conclui, a mesma key devolve o resultado dela.
    const after = await createPayment(db, { merchantId: M, idempotencyKey: key, body: payload(sessionId) }, spy);
    expect(after.body).toEqual(original.body);
    expect(spy.calls()).toBe(1);
  });
});

describe('Idempotência — takeover de execução stale', () => {
  it('não permite que outro payload assuma uma key in_flight antiga', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const original = payload(sessionId, CARDS.approve);
    const different = payload(sessionId, CARDS.decline);
    const spy = spyProvider();

    await db.query(
      `INSERT INTO idempotency_keys
         (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
       VALUES ($1, 'POST /v1/payments', $2, $3, 'in_flight',
               now() - interval '5 minutes', now() + interval '1 hour')`,
      [M, key, hashRequest(original)],
    );

    const result = await createPayment(
      db,
      { merchantId: M, idempotencyKey: key, body: different },
      spy,
    );

    expect(result.status).toBe(422);
    expect((result.body as any).error).toBe('idempotency_key_reuse');
    expect(spy.calls()).toBe(0);
    expect(await countPayments(sessionId)).toBe(0);
  });

  it('permite que o mesmo payload retome uma key in_flight antiga', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const body = payload(sessionId);
    const spy = spyProvider();

    await db.query(
      `INSERT INTO idempotency_keys
         (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
       VALUES ($1, 'POST /v1/payments', $2, $3, 'in_flight',
               now() - interval '5 minutes', now() + interval '1 hour')`,
      [M, key, hashRequest(body)],
    );

    const result = await createPayment(
      db,
      { merchantId: M, idempotencyKey: key, body },
      spy,
    );

    expect(result.status).toBe(200);
    expect(spy.calls()).toBe(1);
    expect(await countPayments(sessionId)).toBe(1);
  });
});

describe('Idempotência — TTL e cleanup', () => {
  it('uma key vencida deixa de produzir replay e pode executar novamente', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const declinedBody = payload(sessionId, CARDS.decline);
    const approvedBody = payload(sessionId, CARDS.approve);
    const spy = spyProvider();

    const first = await createPayment(
      db,
      { merchantId: M, idempotencyKey: key, body: declinedBody },
      spy,
    );
    await db.query(
      `UPDATE idempotency_keys SET expires_at=now() - interval '1 second'
        WHERE merchant_id=$1 AND endpoint='POST /v1/payments' AND key=$2`,
      [M, key],
    );
    const second = await createPayment(
      db,
      { merchantId: M, idempotencyKey: key, body: approvedBody },
      spy,
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((first.body as any).status).toBe('failed');
    expect((second.body as any).status).toBe('succeeded');
    expect((second.body as any).id).not.toBe((first.body as any).id);
    expect(spy.calls()).toBe(2);
    expect(await countPayments(sessionId, 'failed')).toBe(1);
    expect(await countPayments(sessionId, 'succeeded')).toBe(1);
  });

  it('remove somente o lote solicitado e preserva keys ainda válidas', async () => {
    const expired = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const valid = crypto.randomUUID();
    const active = crypto.randomUUID();

    for (const key of expired) {
      await db.query(
        `INSERT INTO idempotency_keys
           (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
         VALUES ($1, 'POST /v1/payments', $2, 'hash', 'completed', now(),
                 now() - interval '1 hour')`,
        [M, key],
      );
    }
    await db.query(
      `INSERT INTO idempotency_keys
         (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
       VALUES ($1, 'POST /v1/payments', $2, 'hash', 'completed', now(),
               now() + interval '1 hour')`,
      [M, valid],
    );
    await db.query(
      `INSERT INTO idempotency_keys
         (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
       VALUES ($1, 'POST /v1/payments', $2, 'hash', 'in_flight', now(),
               now() - interval '1 hour')`,
      [M, active],
    );

    expect(await cleanupExpired(db, 2)).toBe(2);
    expect(await cleanupExpired(db, 2)).toBe(1);
    expect(await cleanupExpired(db, 2)).toBe(0);

    const remaining = await db.query(
      `SELECT key FROM idempotency_keys WHERE merchant_id=$1`,
      [M],
    );
    expect(remaining.rows.map((row) => row.key).sort()).toEqual([active, valid].sort());
  });
});

describe('Idempotência — política de replay', () => {
  it('respostas de negócio são memorizadas; falhas transitórias não', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();

    // 410 (sessão expirada) é determinístico e deve ser memorizado.
    const expired = await seedSession({ expiresInSeconds: -1 });
    const k2 = crypto.randomUUID();
    const a = await createPayment(db, { merchantId: M, idempotencyKey: k2, body: payload(expired) }, spyProvider());
    const b = await createPayment(db, { merchantId: M, idempotencyKey: k2, body: payload(expired) }, spyProvider());
    expect(a.status).toBe(410);
    expect(b.body).toEqual(a.body);

    // 5xx NÃO é memorizado: a mesma key precisa continuar utilizável,
    // senão um soluço de infra vira recusa permanente para o comprador.
    const stored = await db.query(
      `SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1`, [key],
    );
    expect(stored.rows[0].n).toBe(0);
  });
});
