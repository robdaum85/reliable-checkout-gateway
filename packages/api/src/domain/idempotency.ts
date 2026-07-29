import crypto from 'node:crypto';
import type { PoolClient, Pool } from 'pg';

/**
 * Idempotência: padrão "insert-first".
 *
 * Não usamos SELECT-then-INSERT (clássica race). A própria PRIMARY KEY
 * decide quem é o dono da execução: quem consegue inserir a linha
 * `in_flight` executa; qualquer outro colide e cai no caminho de leitura.
 *
 * Estratégia para requisições SIMULTÂNEAS com a mesma key: 409 Conflict
 * imediato (fail fast), com header Retry-After. A alternativa — segurar a
 * conexão esperando a primeira terminar — foi descartada porque o cartão
 * 9995 demora 10s: prender um worker HTTP por 10s multiplicado por N
 * clientes que apertaram F5 é exatamente como se derruba a API.
 * Quem recebe 409 deve repetir com a MESMA key e vai receber o replay.
 */

export const IDEMPOTENCY_TTL_HOURS = Number(process.env.IDEMPOTENCY_TTL_HOURS ?? 24);
/** in_flight mais velho que isso = processo morreu no meio; pode ser assumido */
export const IDEMPOTENCY_STALE_SECONDS = Number(process.env.IDEMPOTENCY_STALE_SECONDS ?? 90);

export type IdempotencyOutcome =
  | { kind: 'proceed'; key: string }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'conflict' }          // 409 — mesma key ainda em execução
  | { kind: 'payload_mismatch' }; // 422 — mesma key, payload diferente

export function hashRequest(payload: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/** JSON canônico: ordem das chaves não pode mudar o hash. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`)
    .join(',')}}`;
}

export async function claim(
  db: Pool,
  args: { merchantId: string; endpoint: string; key: string; requestHash: string },
): Promise<IdempotencyOutcome> {
  const { merchantId, endpoint, key, requestHash } = args;

  // Transação curta e isolada: o marcador in_flight precisa ficar visível
  // para as concorrentes ANTES de começarmos qualquer trabalho pesado.
  const inserted = await db.query(
    `INSERT INTO idempotency_keys
       (merchant_id, endpoint, key, request_hash, state, locked_at, expires_at)
     VALUES ($1, $2, $3, $4, 'in_flight', now(), now() + ($5 || ' hours')::interval)
     ON CONFLICT (merchant_id, endpoint, key) DO UPDATE
       -- retomada de órfã: só assume se a dona anterior morreu
       SET locked_at = now()
       WHERE idempotency_keys.state = 'in_flight'
         AND idempotency_keys.locked_at < now() - ($6 || ' seconds')::interval
     RETURNING key`,
    [merchantId, endpoint, key, requestHash, IDEMPOTENCY_TTL_HOURS, IDEMPOTENCY_STALE_SECONDS],
  );

  if ((inserted.rowCount ?? 0) > 0) return { kind: 'proceed', key };

  const existing = await db.query(
    `SELECT request_hash, state, response_status, response_body
       FROM idempotency_keys
      WHERE merchant_id = $1 AND endpoint = $2 AND key = $3`,
    [merchantId, endpoint, key],
  );

  const row = existing.rows[0];
  if (!row) return { kind: 'conflict' }; // corrida rara com o expirador; cliente repete

  // Ordem importa: payload divergente é 422 mesmo que a original já tenha terminado.
  if (row.request_hash !== requestHash) return { kind: 'payload_mismatch' };
  if (row.state === 'completed') {
    return { kind: 'replay', status: row.response_status, body: row.response_body };
  }
  return { kind: 'conflict' };
}

/**
 * Quais respostas são memorizadas para replay?
 *
 * MEMORIZAR — respostas determinísticas, que representam um desfecho de
 * negócio já decidido e que repetir não mudaria:
 *   2xx  pagamento aprovado / recusado pelo emissor
 *   409  sessão já paga
 *   410  sessão expirada
 *   422  payload inválido, valor divergente
 *
 * NÃO MEMORIZAR — falhas transitórias, onde congelar a resposta
 * transformaria um soluço de infra em recusa permanente para o comprador:
 *   5xx  erro interno, provider indisponível
 *   408 / timeouts
 *   429  rate limit
 * Nesses casos a linha é APAGADA, liberando a mesma key para nova tentativa.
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

  await client.query(
    `UPDATE idempotency_keys
        SET state='completed', response_status=$4, response_body=$5,
            payment_id=$6, completed_at=now()
      WHERE merchant_id=$1 AND endpoint=$2 AND key=$3`,
    [merchantId, endpoint, key, status, JSON.stringify(body), paymentId ?? null],
  );
}
