import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { createPayment } from '../src/domain/payments.js';
import { reconcileBatch } from '../src/workers/reconciler.js';
import { db, reset, seedSession, payload, countPayments, outboxEvents, CARDS } from './helpers/db.js';
import { spyProvider } from './helpers/spyProvider.js';

const M = 'mrc_123';

beforeEach(reset);
afterAll(() => db.end());

describe('Cartão 0119 — adquirente responde 500 depois de aprovar', () => {
  it('não declara falha; responde 202 e mantém o pagamento em processing', async () => {
    const sessionId = await seedSession();
    const key = crypto.randomUUID();
    const body = payload(sessionId, CARDS.failAfterApproval);
    const spy = spyProvider();
    const first = await createPayment(
      db, { merchantId: M, idempotencyKey: key, body }, spy,
    );
    const replay = await createPayment(
      db, { merchantId: M, idempotencyKey: key, body }, spy,
    );

    // O erro caro seria devolver 'failed' aqui: o cartão foi debitado.
    expect(first.status).toBe(202);
    expect(replay.status).toBe(first.status);
    expect(replay.body).toEqual(first.body);
    expect((replay.body as any).status).toBe('processing');
    expect(spy.calls()).toBe(1);
    expect(await countPayments(sessionId, 'processing')).toBe(1);
    expect(await outboxEvents(sessionId)).toHaveLength(0);
  });

  it('a reconciliação consulta o adquirente e conclui como succeeded', async () => {
    const sessionId = await seedSession();
    await createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId, CARDS.failAfterApproval) },
      spyProvider(),
    );

    // Envelhece o registro para além do limiar, em vez de dormir 30s.
    await db.query(
      `UPDATE payments SET processing_since = now() - interval '5 minutes' WHERE session_id=$1`,
      [sessionId],
    );

    await reconcileBatch(db);

    expect(await countPayments(sessionId, 'succeeded')).toBe(1);
    const events = await outboxEvents(sessionId);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('payment.succeeded');
  });

  it('a ferramenta de demo força a reconciliação sem esperar 30 segundos', async () => {
    const sessionId = await seedSession();
    await createPayment(
      db,
      {
        merchantId: M,
        idempotencyKey: crypto.randomUUID(),
        body: payload(sessionId, CARDS.failAfterApproval),
      },
      spyProvider(),
    );

    expect(await reconcileBatch(db, 10, 0)).toBe(1);
    expect(await countPayments(sessionId, 'succeeded')).toBe(1);
  });

  it('rodar a reconciliação duas vezes não duplica o evento', async () => {
    const sessionId = await seedSession();
    await createPayment(
      db, { merchantId: M, idempotencyKey: crypto.randomUUID(), body: payload(sessionId, CARDS.failAfterApproval) },
      spyProvider(),
    );
    await db.query(`UPDATE payments SET processing_since = now() - interval '5 minutes' WHERE session_id=$1`, [sessionId]);

    // O worker roda em N réplicas; o WHERE status='processing' do UPDATE
    // é o que impede duas delas de emitirem o mesmo evento.
    await Promise.all([reconcileBatch(db), reconcileBatch(db)]);

    expect(await outboxEvents(sessionId)).toHaveLength(1);
  });
});

describe('Processo morto entre a reserva e o desfecho', () => {
  it('pagamento órfão é resolvido pela reconciliação, não abandonado', async () => {
    const sessionId = await seedSession();

    // Simula o crash: a linha existe em 'processing', o adquirente nunca
    // foi chamado, e nenhum processo vai voltar para terminar o fluxo.
    const paymentId = `pay_${crypto.randomUUID()}`;
    await db.query(
      `INSERT INTO payments (id, session_id, merchant_id, amount_cents, status,
                             provider_reference, processing_since)
       VALUES ($1,$2,'mrc_123',15990,'processing',$1, now() - interval '30 minutes')`,
      [paymentId, sessionId],
    );

    await reconcileBatch(db);

    // Sem cobrança no adquirente e passado o prazo, é seguro concluir falha.
    expect(await countPayments(sessionId, 'processing')).toBe(0);
    expect(await countPayments(sessionId, 'failed')).toBe(1);
  });

  it('não conclui nada antes do prazo: pagamento recente segue processing', async () => {
    const sessionId = await seedSession();
    const paymentId = `pay_${crypto.randomUUID()}`;
    await db.query(
      `INSERT INTO payments (id, session_id, merchant_id, amount_cents, status,
                             provider_reference, processing_since)
       VALUES ($1,$2,'mrc_123',15990,'processing',$1, now())`,
      [paymentId, sessionId],
    );

    await reconcileBatch(db);
    // Concluir cedo demais mataria um pagamento que só está lento.
    expect(await countPayments(sessionId, 'processing')).toBe(1);
  });
});
