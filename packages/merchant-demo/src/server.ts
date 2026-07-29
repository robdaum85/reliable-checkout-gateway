import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { registerProxy } from './proxy.js';
import { registerWebhookEndpoint } from './webhooks.js';

const { Pool } = pg;
const app = express();
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5_000,
});
await db.query('SELECT 1');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiOrigin = process.env.PAGFLUX_ORIGIN ?? 'http://api:4000';

app.use(express.json({
  verify: (req, _res, buf) => {
    (req as any).rawBody = buf.toString();
  },
}));
app.use(express.urlencoded({ extended: false }));
app.use('/pagflux-sdk', express.static(path.resolve(__dirname, '../../sdk')));

app.get('/produto', async (_req, res) => {
  const sessionRes = await fetch(`${apiOrigin}/v1/checkout-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      merchant_id: 'mrc_123',
      amount: 15990,
      currency: 'BRL',
      order_id: `pedido-${Date.now()}`,
      success_url: 'http://localhost:3000/obrigado',
    }),
  });
  const session = await sessionRes.json();
  res.type('html').send(`<!doctype html>
  <html lang="pt-BR">
    <head><meta charset="utf-8" /></head>
    <body>
      <h1>Produto demo</h1>
      <p>Session: ${session.session_id}</p>
      <div id="checkout"></div>
      <script src="/pagflux-sdk/pagflux.js"></script>
      <script>
        window.PagFlux.mount({
          container: '#checkout',
          sessionId: '${session.session_id}',
          embedBase: '/pagflux-embed',
          onSucceeded: () => console.log('pago')
        });
      </script>
    </body>
  </html>`);
});

app.get('/obrigado', (_req, res) => {
  res.type('text/plain').send('Pagamento confirmado, obrigado!');
});

registerProxy(app);
registerWebhookEndpoint(app, db);

app.listen(3000, '0.0.0.0', () => {
  console.log('merchant-demo listening on 3000');
});
