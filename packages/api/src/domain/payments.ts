import crypto from 'node:crypto';
import type { Pool } from 'pg';
import { withTransaction } from '../db/client.js';
import * as idem from './idempotency.js';
import { chargeProvider, ProviderUnavailable } from '../provider/client.js';
import { enqueueWebhook } from './outbox.js';

/**
 * ====================================================================
 * O DESENHO EM UMA FRASE
 * Três transações curtas com a chamada de rede ENTRE elas — nunca dentro.
 * Decisão e consequências: ADR-0002.
 *
 *   TX1  reserva  : lock da sessão + criação do pagamento 'processing'
 *   ---  I/O      : chamada ao adquirente (200ms a 10s) — sem lock, sem tx
 *   TX2  desfecho : status final + fechamento da sessão + outbox + idem key
 *
 * Por que não uma transação só envolvendo tudo? Porque o cartão 9995 leva
 * 10 segundos. Uma transação aberta durante esses 10s segura uma conexão
 * do pool e um row lock. Com N pagamentos lentos simultâneos o pool esgota
 * e a API para de responder até para quem só quer consultar uma sessão —
 * uma indisponibilidade total causada por lentidão de um terceiro.
 * O preço dessa escolha é a janela entre TX1 e TX2: se o processo morrer
 * ali, o pagamento fica 'processing'. É exatamente o que o reconciliador
 * (workers/reconciler.ts) existe para resolver.
 * ====================================================================
 */

export type PaymentResult = { status: number; body: Record<string, unknown> };

const ENDPOINT = 'POST /v1/payments';

/**
 * Dependências injetáveis.
 *
 * `onAfterReserve` existe para os TESTES: é a única forma de segurar uma
 * requisição exatamente entre a TX1 e a chamada ao adquirente e provar que
 * a segunda requisição concorrente é barrada NAQUELA janela. Sem uma
 * costura assim, os testes de corrida só passam por sorte de escalonamento.
 *
 * Optei por injeção de dependência em vez de um hook global lido de
 * NODE_ENV: nada de específico de teste sobra no caminho de produção — o
 * default é um no-op e o objeto inteiro é opcional.
 */
export type PaymentDeps = {
  charge: typeof chargeProvider;
  onAfterSessionLock?: () => Promise<void>;
  onAfterReserve?: () => Promise<void>;
};

const defaultDeps: PaymentDeps = { charge: chargeProvider };

export async function createPayment(
  db: Pool,
  args: {
    merchantId: string;
    idempotencyKey: string;
    body: { session_id: string; card_number: string; holder_name: string; exp: string };
  },
  deps: PaymentDeps = defaultDeps,
): Promise<PaymentResult> {
  const { merchantId, idempotencyKey, body } = args;
  const requestHash = idem.hashRequest(body);

  const claim = await idem.claim(db, {
    merchantId, endpoint: ENDPOINT, key: idempotencyKey, requestHash,
  });

  if (claim.kind === 'replay') return { status: claim.status, body: claim.body as any };
  if (claim.kind === 'payload_mismatch') {
    return {
      status: 422,
      body: {
        error: 'idempotency_key_reuse',
        message: 'Esta Idempotency-Key já foi usada com um payload diferente.',
      },
    };
  }
  if (claim.kind === 'conflict') {
    return {
      status: 409,
      body: {
        error: 'request_in_progress',
        message: 'Uma requisição com esta Idempotency-Key está em andamento. Repita em instantes com a mesma key.',
      },
    };
  }

  const paymentId = `pay_${crypto.randomUUID()}`;
  const providerReference = paymentId; // determinístico: é a chave da reconciliação

  // ---------- TX1: reserva ----------
  let reserved: { amount: number } | null = null;
  try {
    reserved = await withTransaction(db, async (tx) => {
      // Lock pessimista. Escolha deliberada sobre lock otimista com versão:
      // aqui a contenção é sobre UMA linha e a operação tem efeito colateral
      // externo irreversível (cobrar o cartão). Otimista detecta o conflito
      // tarde demais — depois de já ter chamado o adquirente duas vezes.
      const s = await tx.query(
        `SELECT id, status, amount_cents, expires_at
           FROM checkout_sessions
          WHERE id = $1 AND merchant_id = $2
          FOR UPDATE`,
        [body.session_id, merchantId],
      );
      const session = s.rows[0];
      if (!session) throw new HttpError(404, 'session_not_found', 'Sessão não encontrada.');
      if (deps.onAfterSessionLock) await deps.onAfterSessionLock();

      // Expiração é avaliada NO MOMENTO DA RESERVA, dentro do lock, e o
      // veredito vale para toda a tentativa. Se a sessão vencer enquanto o
      // adquirente processa, o pagamento é honrado — já foi autorizado sob
      // uma sessão válida. Cancelar depois de cobrar o cartão seria pior
      // para o comprador do que aceitar 10s de atraso. (Documentado no README.)
      if (session.status === 'completed') {
        throw new HttpError(409, 'session_already_paid', 'Esta sessão já foi paga.');
      }
      if (session.status === 'expired' || new Date(session.expires_at) <= new Date()) {
        await tx.query(
          `UPDATE checkout_sessions SET status='expired', updated_at=now()
            WHERE id=$1 AND status='open'`,
          [session.id],
        );
        throw new HttpError(410, 'session_expired', 'Esta sessão de checkout expirou.');
      }

      await tx.query(
        `INSERT INTO payments
           (id, session_id, merchant_id, amount_cents, status, card_last4,
            provider_reference, processing_since)
         VALUES ($1, $2, $3, $4, 'processing', $5, $6, now())`,
        [paymentId, session.id, merchantId, session.amount_cents,
         body.card_number.slice(-4), providerReference],
      );

      return { amount: Number(session.amount_cents) };
    });
  } catch (err) {
    const out = toResult(err);
    await finishIdem(db, merchantId, idempotencyKey, out, undefined);
    return out;
  }

  // Ponto de observação para os testes de concorrência. Em produção é um
  // no-op e o motor de JIT elimina a chamada.
  if (deps.onAfterReserve) await deps.onAfterReserve();

  // ---------- I/O: fora de qualquer transação ----------
  let outcome: { status: 'succeeded' | 'failed'; chargeId?: string; reason?: string };
  try {
    const charge = await deps.charge({
      reference: providerReference,
      cardNumber: body.card_number,
      amountCents: reserved.amount,
    });
    outcome = charge.approved
      ? { status: 'succeeded', chargeId: charge.chargeId }
      : { status: 'failed', chargeId: charge.chargeId, reason: charge.declineReason };
  } catch (err) {
    if (err instanceof ProviderUnavailable) {
      // Cartão 0119: o adquirente respondeu 500 mas PODE ter aprovado.
      // Nunca decidimos 'failed' por conta própria aqui — só o reconciliador,
      // depois de PERGUNTAR ao adquirente, tem direito de decidir.
      // O pagamento permanece 'processing' de propósito.
      const out: PaymentResult = {
        status: 202,
        body: { id: paymentId, status: 'processing', message: 'Pagamento em processamento.' },
      };
      // O 202 é a primeira resposta observada e também faz parte do contrato
      // idempotente. O cliente consulta o desfecho em GET /v1/payments/:id.
      await finishIdem(db, merchantId, idempotencyKey, out, paymentId);
      return out;
    }
    throw err;
  }

  // ---------- TX2: desfecho ----------
  const result = await withTransaction(db, async (tx) => {
    const upd = await tx.query(
      `UPDATE payments
          SET status=$2, provider_charge_id=$3, failure_reason=$4, updated_at=now(), version=version + 1
        WHERE id=$1 AND status='processing'
        RETURNING id, status, amount_cents, failure_reason, version`,
      [paymentId, outcome.status, outcome.chargeId ?? null, outcome.reason ?? null],
    );

    // Linha não atualizada = o reconciliador chegou antes. Ele venceu; respeitamos.
    if (upd.rowCount === 0) {
      const cur = await tx.query(`SELECT id, status, failure_reason FROM payments WHERE id=$1`, [paymentId]);
      return { status: 200, body: cur.rows[0] };
    }

    if (outcome.status === 'succeeded') {
      await tx.query(
        `UPDATE checkout_sessions SET status='completed', updated_at=now() WHERE id=$1`,
        [body.session_id],
      );
    }

    // Outbox na MESMA transação do desfecho. Se este COMMIT falhar, o
    // pagamento criado na TX1 permanece processing, sem estado final e sem
    // evento. Se der certo, estado final e evento tornam-se duráveis juntos.
    const paymentVersion = Number(upd.rows[0]?.version ?? 1);
    await enqueueWebhook(tx, {
      merchantId,
      eventType: outcome.status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
      payload: {
        payment_id: paymentId,
        session_id: body.session_id,
        amount: reserved.amount,
        status: outcome.status,
        failure_reason: outcome.reason ?? null,
        version: paymentVersion,
      },
    });

    const out: PaymentResult = {
      status: 200,
      body: {
        id: paymentId,
        status: outcome.status,
        amount: reserved.amount,
        failure_reason: outcome.reason ?? null,
      },
    };

    await idem.finish(tx, {
      merchantId, endpoint: ENDPOINT, key: idempotencyKey,
      status: out.status, body: out.body, paymentId,
    });

    return out;
  });

  return result;
}

// ---------------------------------------------------------------

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function toResult(err: unknown): PaymentResult {
  if (err instanceof HttpError) {
    return { status: err.status, body: { error: err.code, message: err.message } };
  }
  // Violação do índice único parcial = outra requisição venceu a corrida.
  // A rede de segurança do banco funcionou; traduzimos para 409.
  if (isUniqueViolation(err)) {
    return {
      status: 409,
      body: { error: 'payment_already_in_progress', message: 'Já existe um pagamento em andamento ou concluído para esta sessão.' },
    };
  }
  throw err;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as any).code === '23505';
}

async function finishIdem(
  db: Pool, merchantId: string, key: string, out: PaymentResult, paymentId?: string,
) {
  await withTransaction(db, (tx) =>
    idem.finish(tx, {
      merchantId, endpoint: ENDPOINT, key,
      status: out.status, body: out.body, paymentId,
    }),
  );
}
