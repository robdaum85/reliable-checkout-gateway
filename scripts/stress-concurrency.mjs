import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const apiOrigin = process.env.API_ORIGIN ?? 'http://localhost:4000';
const providerOrigin = process.env.PROVIDER_ORIGIN ?? 'http://localhost:4001';
const concurrency = Number(process.env.CONCURRENCY ?? 50);
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://pagflux:pagflux@localhost:5432/pagflux';

if (!Number.isInteger(concurrency) || concurrency < 2 || concurrency > 100) {
  throw new Error('CONCURRENCY deve ser um inteiro entre 2 e 100');
}

const db = new Pool({ connectionString: databaseUrl });

async function json(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function createSession(label) {
  const result = await json(`${apiOrigin}/v1/checkout-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      merchant_id: 'mrc_123',
      amount: 15990,
      currency: 'BRL',
      order_id: `stress-${label}-${crypto.randomUUID()}`,
      success_url: 'http://localhost:3000/obrigado',
    }),
  });
  if (result.status !== 201) {
    throw new Error(`Falha ao criar sessão: ${result.status} ${JSON.stringify(result.body)}`);
  }
  return result.body.session_id;
}

async function providerStats() {
  const result = await json(`${providerOrigin}/internal/stats`);
  if (result.status !== 200) {
    throw new Error('Endpoint de estatísticas do provider indisponível');
  }
  return result.body;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

async function sampleHealth() {
  const samples = [];
  for (let i = 0; i < 20; i += 1) {
    const started = performance.now();
    const response = await fetch(`${apiOrigin}/health`);
    if (!response.ok) throw new Error(`Health respondeu ${response.status}`);
    samples.push(performance.now() - started);
  }
  return {
    samples: samples.length,
    average_ms: Number((samples.reduce((sum, n) => sum + n, 0) / samples.length).toFixed(2)),
    p95_ms: Number(percentile(samples, 95).toFixed(2)),
    max_ms: Number(Math.max(...samples).toFixed(2)),
  };
}

async function databaseResult(sessionId) {
  const result = await db.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
            count(DISTINCT provider_reference)::int AS provider_references
       FROM payments
      WHERE session_id = $1`,
    [sessionId],
  );
  return result.rows[0];
}

function statusDistribution(results) {
  return Object.fromEntries(
    [...new Set(results.map((result) => result.status))]
      .sort((a, b) => a - b)
      .map((status) => [status, results.filter((result) => result.status === status).length]),
  );
}

async function runScenario(name, keyForRequest) {
  const sessionId = await createSession(name);
  const before = await providerStats();
  const sharedKey = crypto.randomUUID();
  const payload = {
    session_id: sessionId,
    card_number: '4000000000009995',
    holder_name: 'Teste de concorrência',
    exp: '12/30',
  };

  const started = performance.now();
  const requests = Array.from({ length: concurrency }, (_, index) =>
    json(`${apiOrigin}/v1/payments`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': keyForRequest(sharedKey, index),
      },
      body: JSON.stringify(payload),
    }),
  );

  await new Promise((resolve) => setTimeout(resolve, 150));
  const health = await sampleHealth();
  const responses = await Promise.all(requests);
  const durationMs = performance.now() - started;
  const after = await providerStats();
  const database = await databaseResult(sessionId);

  const result = {
    name,
    concurrency,
    duration_ms: Number(durationMs.toFixed(2)),
    http_statuses: statusDistribution(responses),
    database,
    provider: {
      charge_requests: after.charge_requests - before.charge_requests,
      created_charges: after.created_charges - before.created_charges,
      replayed_charges: after.replayed_charges - before.replayed_charges,
    },
    health,
  };

  if (database.total !== 1 || database.succeeded !== 1) {
    throw new Error(`${name}: invariantes do banco falharam: ${JSON.stringify(result)}`);
  }
  if (result.provider.charge_requests !== 1 || result.provider.created_charges !== 1) {
    throw new Error(`${name}: mais de uma chamada chegou ao provider: ${JSON.stringify(result)}`);
  }
  if (health.max_ms >= 1_000) {
    throw new Error(`${name}: API bloqueada durante I/O do provider: ${JSON.stringify(result)}`);
  }
  return result;
}

try {
  const results = [
    await runScenario('same-idempotency-key', (sharedKey) => sharedKey),
    await runScenario('different-idempotency-keys', () => crypto.randomUUID()),
  ];
  console.log(JSON.stringify({ executed_at: new Date().toISOString(), results }, null, 2));
} finally {
  await db.end();
}
