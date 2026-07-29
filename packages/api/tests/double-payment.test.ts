import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { createPayment } from '../src/domain/payments.js';
import { db, reset, seedSession, payload, countPayments, CARDS } from './helpers/db.js';
import { barrier, gate, repeat, tally } from './helpers/concurrency.js';
import { spyProvider } from './helpers/spyProvider.js';

const M = 'mrc_123';

beforeEach(reset);
afterAll(() => db.end());

/**
 * ====================================================================
 * O teste mais importante do desafio.
 *
 * Note que aqui as keys de idempotência são TODAS DIFERENTES. Isso é
 * deliberado: com a mesma key, a idempotência resolveria sozinha e o teste
 * não diria nada sobre locking. Keys distintas representam o caso real —
 * duas abas, ou um comprador impaciente que reabriu o checkout — e forçam
 * a garantia a vir do lock da sessão e do índice único parcial.
 * ====================================================================
 */
describe('Duplo pagamento na mesma sessão', () => {
  it('o lock da sessão bloqueia uma segunda reserva antes do INSERT', async () => {
    const sessionId = await seedSession();
    const spy = spyProvider();
    const lockGate = gate();
    let secondSettled = false;

    const first = createPayment(
      db,
      { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId) },
      { ...spy, onAfterSessionLock: lockGate.hold },
    );
    await lockGate.waitUntilReached();

    const second = createPayment(
      db,
      {
        merchantId: M,
        idempotencyKey: crypto.randomUUID(),
        body: payload(sessionId, CARDS.decline),
      },
      spy,
    ).finally(() => {
      secondSettled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const settledWhileLocked = secondSettled;
    lockGate.release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(409);
    expect(settledWhileLocked).toBe(false);
    expect(spy.calls()).toBe(1);
  });

  it('10 requisições concorrentes, keys diferentes → exatamente um succeeded', async () => {
    await repeat(20, async () => {
      await reset();
      const sessionId = await seedSession();
      const spy = spyProvider();
      const N = 10;
      const arrive = barrier(N);

      const results = await Promise.all(
        Array.from({ length: N }, () =>
          arrive().then(() =>
            createPayment(
              db,
              { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId) },
              spy,
            ),
          ),
        ),
      );

      // A garantia de negócio.
      expect(await countPayments(sessionId, 'succeeded')).toBe(1);

      // A garantia financeira: o cartão só pode ter sido apresentado uma
      // vez. Um sistema que cobrasse 10 vezes e estornasse 9 passaria na
      // asserção acima e ainda assim seria um incidente.
      expect(spy.calls()).toBe(1);

      // Exatamente uma resposta de sucesso; as demais recusadas de forma
      // limpa, sem 500.
      const counts = tally(results);
      expect(counts[200]).toBe(1);
      expect(counts[409]).toBe(N - 1);
      expect(counts[500]).toBeUndefined();

      // Um único evento emitido — o lojista não pode ver 10 vendas.
      const events = await db.query(
        `SELECT count(*)::int AS n FROM webhook_outbox WHERE payload->>'session_id' = $1`,
        [sessionId],
      );
      expect(events.rows[0].n).toBe(1);
    });
  });

  it('a segunda requisição é barrada NA JANELA entre a reserva e o adquirente', async () => {
    // Sem o portão, a primeira requisição poderia terminar inteira antes
    // de a segunda começar, e o teste passaria mesmo sem lock nenhum.
    // Aqui a segunda chega quando a primeira está comprovadamente parada
    // no meio do fluxo — é a janela que realmente precisa estar protegida.
    const sessionId = await seedSession();
    const spy = spyProvider();
    const g = gate();

    const first = createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId) },
      { ...spy, onAfterReserve: g.hold },
    );
    await g.waitUntilReached();

    const second = await createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId) }, spy,
    );

    expect(second.status).toBe(409);
    expect((second.body as any).error).toBe('payment_already_in_progress');

    g.release();
    expect((await first).status).toBe(200);
    expect(spy.calls()).toBe(1);
  });

  it('após uma recusa, a sessão continua pagável com outro cartão', async () => {
    // A contrapartida do teste acima: o índice de "um in-flight por sessão"
    // não pode transformar uma recusa em sessão morta. Linhas 'failed' saem
    // do índice parcial justamente para isto.
    const sessionId = await seedSession();

    const declined = await createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId, CARDS.decline) },
      spyProvider(),
    );
    expect((declined.body as any).status).toBe('failed');

    const approved = await createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId, CARDS.approve) },
      spyProvider(),
    );
    expect((approved.body as any).status).toBe('succeeded');
    expect(await countPayments(sessionId, 'succeeded')).toBe(1);
  });

  it('sessão já paga rejeita nova tentativa com 409', async () => {
    const sessionId = await seedSession();
    await createPayment(db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId) }, spyProvider());

    const late = await createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId) }, spyProvider(),
    );
    expect(late.status).toBe(409);
    expect(await countPayments(sessionId, 'succeeded')).toBe(1);
  });
});

describe('Comportamento sob carga — pagamentos lentos simultâneos', () => {
  it('5 pagamentos de 10s em paralelo não impedem a API de responder', async () => {
    // O requisito "pense em como seu design se comporta com vários
    // pagamentos lentos simultâneos" vira asserção aqui: se a chamada ao
    // adquirente estivesse dentro da transação, estas 5 requisições
    // segurariam 5 conexões do pool por 10s e a consulta abaixo ficaria
    // enfileirada. O teste falha por TIMEOUT, não por asserção — que é
    // exatamente o sintoma que o desenho evita.
    const sessions = await Promise.all(Array.from({ length: 5 }, () => seedSession()));
    const provider = spyProvider();
    let charging = 0;
    let allCharging!: () => void;
    const allReachedProvider = new Promise<void>((resolve) => {
      allCharging = resolve;
    });
    const observedProvider = {
      ...provider,
      charge: async (args: Parameters<typeof provider.charge>[0]) => {
        charging += 1;
        if (charging === sessions.length) allCharging();
        return provider.charge(args);
      },
    };

    const slowPayments = Promise.all(
      sessions.map((s) =>
        createPayment(
          db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(s, CARDS.slow) },
          observedProvider,
        ),
      ),
    );

    // Enquanto os 5 estão parados no adquirente, uma leitura simples
    // precisa responder rápido.
    await allReachedProvider;
    const started = Date.now();
    await db.query(`SELECT 1`);
    const other = await seedSession();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(other).toBeTruthy();

    const results = await slowPayments;
    expect(results.every((r) => r.status === 200)).toBe(true);
  }, 30_000);

  it('duas requisições concorrentes no MESMO cartão lento não geram cobrança dupla', async () => {
    const sessionId = await seedSession();
    const spy = spyProvider();
    const arrive = barrier(2);

    const race = () =>
      arrive().then(() =>
        createPayment(
          db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId, CARDS.slow) },
          spy,
        ),
      );

    const results = await Promise.all([race(), race()]);
    expect(tally(results)).toEqual({ 200: 1, 409: 1 });
    expect(spy.calls()).toBe(1);
    expect(await countPayments(sessionId, 'succeeded')).toBe(1);
  }, 30_000);
});

describe('Atomicidade do desfecho e da outbox', () => {
  it('falha no INSERT da outbox reverte o estado final do pagamento', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();

    await db.query(`
      CREATE OR REPLACE FUNCTION fail_pagflux_outbox_insert()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced outbox failure';
      END;
      $$;
      CREATE TRIGGER fail_pagflux_outbox_insert
      BEFORE INSERT ON webhook_outbox
      FOR EACH ROW EXECUTE FUNCTION fail_pagflux_outbox_insert();
    `);

    try {
      await expect(
        createPayment(
          db,
          { merchantId: M, idempotencyKey: key, body: payload(sessionId) },
          spyProvider(),
        ),
      ).rejects.toThrow('forced outbox failure');

      const payment = await db.query(
        `SELECT status FROM payments WHERE session_id=$1`,
        [sessionId],
      );
      const session = await db.query(
        `SELECT status FROM checkout_sessions WHERE id=$1`,
        [sessionId],
      );
      const outbox = await db.query(
        `SELECT count(*)::int AS n FROM webhook_outbox
          WHERE payload->>'session_id'=$1`,
        [sessionId],
      );

      // TX1 já existe; o que precisa ser atômico é o desfecho da TX2.
      expect(payment.rows[0].status).toBe('processing');
      expect(session.rows[0].status).toBe('open');
      expect(outbox.rows[0].n).toBe(0);
    } finally {
      await db.query(`
        DROP TRIGGER IF EXISTS fail_pagflux_outbox_insert ON webhook_outbox;
        DROP FUNCTION IF EXISTS fail_pagflux_outbox_insert();
      `);
    }
  });
});
