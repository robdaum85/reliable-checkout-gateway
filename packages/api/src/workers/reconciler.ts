import type { Pool } from 'pg';
import { withTransaction } from '../db/client.js';
import { getCharge } from '../provider/client.js';
import { enqueueWebhook } from '../domain/outbox.js';

/**
 * Reconciliador — a resposta para "não pode ficar 'processing' para sempre".
 *
 * Um pagamento fica órfão em dois cenários:
 *   1. o adquirente respondeu 500 depois de aprovar (cartão 0119);
 *   2. o processo da API morreu entre a TX1 e a TX2.
 *
 * Nos dois casos a verdade está no adquirente, então nós PERGUNTAMOS em vez
 * de adivinhar. Marcar como 'failed' por timeout seria o erro mais caro
 * possível: o cartão do comprador foi debitado e o pedido não é entregue.
 */
const STUCK_AFTER_SECONDS = Number(process.env.RECONCILE_AFTER_SECONDS ?? 30);
const GIVE_UP_AFTER_SECONDS = Number(process.env.RECONCILE_GIVE_UP_SECONDS ?? 900);

export async function reconcileBatch(
  db: Pool,
  batchSize = 10,
  stuckAfterSeconds = STUCK_AFTER_SECONDS,
): Promise<number> {
  const stuck = await db.query(
    `SELECT id, session_id, merchant_id, amount_cents, provider_reference, processing_since
       FROM payments
      WHERE status = 'processing'
        AND processing_since < now() - ($1 || ' seconds')::interval
      ORDER BY processing_since
      LIMIT $2`,
    [stuckAfterSeconds, batchSize],
  );

  for (const p of stuck.rows) {
    let charge;
    try {
      charge = await getCharge(p.provider_reference);
    } catch {
      continue; // adquirente fora do ar: tenta de novo no próximo ciclo
    }

    // Não existe no adquirente e já faz muito tempo: a cobrança nunca
    // chegou a ser criada. Aí sim é seguro declarar 'failed'.
    if (!charge) {
      const age = Date.now() - new Date(p.processing_since).getTime();
      if (age > GIVE_UP_AFTER_SECONDS * 1000) {
        await settle(db, p, 'failed', null, 'no_charge_at_acquirer');
      }
      continue;
    }
    if (charge.status === 'pending') continue;

    await settle(
      db, p,
      charge.status === 'approved' ? 'succeeded' : 'failed',
      charge.chargeId,
      charge.declineReason ?? null,
    );
  }
  return stuck.rowCount ?? 0;
}

async function settle(
  db: Pool, payment: any,
  status: 'succeeded' | 'failed', chargeId: string | null, reason: string | null,
) {
  await withTransaction(db, async (tx) => {
    // WHERE status='processing' é a guarda contra corrida com a requisição
    // original, que pode ter destravado ao mesmo tempo. Quem perder não
    // emite evento duplicado.
    const upd = await tx.query(
      `UPDATE payments SET status=$2, provider_charge_id=$3, failure_reason=$4, updated_at=now(), version=version + 1
        WHERE id=$1 AND status='processing'
        RETURNING id, version`,
      [payment.id, status, chargeId, reason],
    );
    if (upd.rowCount === 0) return;

    if (status === 'succeeded') {
      await tx.query(
        `UPDATE checkout_sessions SET status='completed', updated_at=now() WHERE id=$1`,
        [payment.session_id],
      );
    }
    const paymentVersion = Number(upd.rows[0]?.version ?? 1);
    await enqueueWebhook(tx, {
      merchantId: payment.merchant_id,
      eventType: status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
      payload: {
        payment_id: payment.id,
        session_id: payment.session_id,
        amount: Number(payment.amount_cents),
        status,
        failure_reason: reason,
        reconciled: true,
        version: paymentVersion,
      },
    });
  });
}

export function startReconciler(db: Pool, intervalMs = 5_000): NodeJS.Timeout {
  return setInterval(() => {
    reconcileBatch(db).catch((e) => console.error('[reconciler]', e));
  }, intervalMs);
}
