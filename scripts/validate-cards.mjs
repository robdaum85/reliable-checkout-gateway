import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const apiOrigin = process.env.API_ORIGIN ?? 'http://localhost:4000';
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://pagflux:pagflux@localhost:5432/pagflux';
const db = new Pool({ connectionString: databaseUrl });

const cases = [
  {
    name: 'approved',
    card: '4242424242424242',
    initialHttp: 200,
    finalPayment: 'succeeded',
    merchantOrder: 'paid',
  },
  {
    name: 'declined',
    card: '4000000000000002',
    initialHttp: 200,
    initialPayment: 'failed',
    finalPayment: 'failed',
    failureReason: 'insufficient_funds',
    merchantOrder: 'payment_failed',
  },
  {
    name: 'slow',
    card: '4000000000009995',
    initialHttp: 200,
    finalPayment: 'succeeded',
    merchantOrder: 'paid',
  },
  {
    name: 'reconciliation',
    card: '4000000000000119',
    initialHttp: 202,
    initialPayment: 'processing',
    finalPayment: 'succeeded',
    merchantOrder: 'paid',
    reconcile: true,
  },
];

async function json(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function createSession(name) {
  const response = await json(`${apiOrigin}/v1/checkout-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      merchant_id: 'mrc_123',
      amount: 15990,
      currency: 'BRL',
      order_id: `cards-${name}-${crypto.randomUUID()}`,
      success_url: 'http://localhost:3000/obrigado',
    }),
  });
  if (response.status !== 201) {
    throw new Error(`Criação de sessão falhou: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body.session_id;
}

async function runJob(name) {
  const response = await json(`${apiOrigin}/internal/jobs/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (response.status !== 200) {
    throw new Error(`Job ${name} falhou: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

async function state(sessionId) {
  const result = await db.query(
    `SELECT p.id AS payment_id,
            p.status AS payment_status,
            p.failure_reason,
            s.status AS session_status,
            o.status AS outbox_status,
            mo.status AS merchant_status,
            mo.last_version
       FROM checkout_sessions s
       JOIN payments p ON p.session_id = s.id
       LEFT JOIN webhook_outbox o ON o.payload->>'payment_id' = p.id
       LEFT JOIN merchant_demo.orders mo ON mo.order_id = s.id
      WHERE s.id = $1
      ORDER BY o.occurred_at DESC
      LIMIT 1`,
    [sessionId],
  );
  return result.rows[0];
}

async function waitForDelivered(sessionId, expectedMerchantStatus) {
  const deadline = Date.now() + 5_000;
  let current;
  while (Date.now() < deadline) {
    current = await state(sessionId);
    if (
      current?.outbox_status === 'delivered' &&
      current?.merchant_status === expectedMerchantStatus
    ) {
      return current;
    }
    await runJob('webhooks');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Webhook não entregue para ${sessionId}: ${JSON.stringify(current)}`);
}

async function validate(testCase) {
  const sessionId = await createSession(testCase.name);
  const started = performance.now();
  const payment = await json(`${apiOrigin}/v1/payments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      session_id: sessionId,
      card_number: testCase.card,
      holder_name: 'Validação PagFlux',
      exp: '12/30',
    }),
  });
  const responseMs = performance.now() - started;

  if (payment.status !== testCase.initialHttp) {
    throw new Error(`${testCase.name}: HTTP ${payment.status}, esperado ${testCase.initialHttp}`);
  }
  if (testCase.initialPayment && payment.body.status !== testCase.initialPayment) {
    throw new Error(
      `${testCase.name}: estado inicial ${payment.body.status}, esperado ${testCase.initialPayment}`,
    );
  }

  let reconcileProcessed = 0;
  if (testCase.reconcile) {
    const reconciliation = await runJob('reconcile');
    reconcileProcessed = reconciliation.processed;
    if (reconcileProcessed < 1) {
      throw new Error('Reconciliação forçada não encontrou o pagamento 0119');
    }
  }

  const final = await waitForDelivered(sessionId, testCase.merchantOrder);
  if (final.payment_status !== testCase.finalPayment) {
    throw new Error(
      `${testCase.name}: estado final ${final.payment_status}, esperado ${testCase.finalPayment}`,
    );
  }
  if (testCase.failureReason && final.failure_reason !== testCase.failureReason) {
    throw new Error(
      `${testCase.name}: motivo ${final.failure_reason}, esperado ${testCase.failureReason}`,
    );
  }

  return {
    name: testCase.name,
    http_status: payment.status,
    initial_status: payment.body.status,
    response_ms: Number(responseMs.toFixed(2)),
    reconcile_processed: reconcileProcessed,
    final: {
      payment: final.payment_status,
      session: final.session_status,
      outbox: final.outbox_status,
      merchant: final.merchant_status,
      version: final.last_version,
    },
  };
}

try {
  const results = [];
  for (const testCase of cases) results.push(await validate(testCase));
  console.log(JSON.stringify({ executed_at: new Date().toISOString(), results }, null, 2));
} finally {
  await db.end();
}
