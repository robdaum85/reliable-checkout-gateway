import { expect, test } from '@playwright/test';
import pg from 'pg';

const { Pool } = pg;
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://pagflux:pagflux@localhost:5432/pagflux';

test('4242 navega a janela pai e conclui pagamento, sessão e webhook', async ({ page }) => {
  const db = new Pool({ connectionString: databaseUrl });
  try {
    const statsBefore = await page.request.get('http://localhost:4001/internal/stats');
    expect(statsBefore.ok()).toBeTruthy();
    const before = await statsBefore.json();

    await page.goto('/produto');
    const sessionText = await page.getByText(/^Session: cs_/).textContent();
    const sessionId = sessionText?.replace('Session: ', '');
    expect(sessionId).toMatch(/^cs_/);

    const checkout = page.frameLocator('iframe[title="Pagamento seguro PagFlux"]');
    await expect(checkout.getByLabel('Número do cartão')).toBeVisible();
    await checkout.getByLabel('Número do cartão').fill('4242 4242 4242 4242');
    await checkout.getByLabel('Nome impresso no cartão').fill('Cliente E2E');
    await checkout.getByLabel('Validade').fill('12/30');
    await checkout.getByRole('button', { name: /Pagar R\$\s*159,90/ }).click();

    await expect(checkout.getByRole('progressbar', { name: 'Processando pagamento' }))
      .toBeVisible();
    await expect(page).toHaveURL('http://localhost:3000/obrigado');
    await expect(page.getByText('Pagamento confirmado, obrigado!')).toBeVisible();

    await expect.poll(async () => {
      const result = await db.query(
        `SELECT p.status AS payment_status, s.status AS session_status,
                o.status AS webhook_status, mo.status AS merchant_status
           FROM checkout_sessions s
           JOIN payments p ON p.session_id = s.id
           JOIN webhook_outbox o ON o.payload->>'payment_id' = p.id
           LEFT JOIN merchant_demo.orders mo ON mo.order_id = s.id
          WHERE s.id = $1`,
        [sessionId],
      );
      return result.rows[0] ?? null;
    }).toEqual({
      payment_status: 'succeeded',
      session_status: 'completed',
      webhook_status: 'delivered',
      merchant_status: 'paid',
    });

    const statsAfter = await page.request.get('http://localhost:4001/internal/stats');
    const after = await statsAfter.json();
    expect(after.charge_requests - before.charge_requests).toBe(1);
  } finally {
    await db.end();
  }
});
