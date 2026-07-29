import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import path from 'node:path';
import { createPool } from './db/client.js';
import { registerSessionRoutes } from './routes/checkout-sessions.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { startWebhookDispatcher, dispatchBatch } from './workers/webhook-dispatcher.js';
import { startReconciler, reconcileBatch } from './workers/reconciler.js';
import { startIdempotencyCleaner } from './workers/idempotency-cleaner.js';

const db = await createPool();
const app = Fastify({ logger: true });

registerSessionRoutes(app, db);
registerPaymentRoutes(app, db);

// ---------------------------------------------------------------
// Headers de framing na página do checkout.
//
// X-Frame-Options é removido de propósito: ele só entende DENY /
// SAMEORIGIN / ALLOW-FROM (obsoleto) e não consegue expressar "estas N
// origens". CSP frame-ancestors expressa, e navegadores atuais dão
// precedência a ela. Manter os dois só criaria conflito.
// ---------------------------------------------------------------
app.get('/checkout/:sessionId', async (req, reply) => {
  const { sessionId } = req.params as any;
  const r = await db.query(
    `SELECT m.allowed_origins
       FROM checkout_sessions s JOIN merchants m ON m.id = s.merchant_id
      WHERE s.id = $1`,
    [sessionId],
  );
  if (r.rowCount === 0) return reply.code(404).send('sessão não encontrada');

  const ancestors = (r.rows[0].allowed_origins as string[]).join(' ') || "'none'";
  reply
    .header('content-security-policy', `frame-ancestors ${ancestors}`)
    .removeHeader('x-frame-options')
    .type('text/html');

  return reply.sendFile('index.html');
});

app.register(fastifyStatic, {
  root: path.resolve('./public'), // build do checkout-web
  prefix: '/checkout/',
});

app.get('/health', async () => ({ ok: true }));

app.get('/ready', async (req, reply) => {
  try {
    await db.query('SELECT 1');
    return reply.send({ ok: true, checks: { postgres: 'up' } });
  } catch (error) {
    req.log.error({ error }, 'readiness check failed');
    return reply.code(503).send({ ok: false, checks: { postgres: 'down' } });
  }
});

app.post('/internal/jobs/reconcile', async (_req, reply) => {
  // Ferramenta de demo/avaliação: sem autenticação por design.
  const processed = await reconcileBatch(db, 10, 0);
  return reply.send({ processed });
});

app.post('/internal/jobs/webhooks', async (_req, reply) => {
  // Ferramenta de demo/avaliação: sem autenticação por design.
  const processed = await dispatchBatch(db);
  return reply.send({ processed });
});

startWebhookDispatcher(db);
startReconciler(db);
startIdempotencyCleaner(db);

app.listen({ port: 4000, host: '0.0.0.0' });
