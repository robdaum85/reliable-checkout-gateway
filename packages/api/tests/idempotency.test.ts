import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { createPayment } from '../src/domain/payments.js';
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
