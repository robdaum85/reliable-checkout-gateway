import Fastify from 'fastify';
import crypto from 'node:crypto';

/**
 * Adquirente simulado. Estado em memória de propósito: representa um
 * sistema externo cujo estado NÃO controlamos e cuja única interface é a
 * API. Guarda por `reference` para permitir a consulta da reconciliação.
 */
type Charge = {
  chargeId: string;
  reference: string;
  status: 'approved' | 'declined' | 'pending';
  declineReason?: string;
};

const charges = new Map<string, Charge>();
let chargeRequests = 0;
let createdCharges = 0;
let replayedCharges = 0;
const app = Fastify({ logger: false });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const digits = (s: string) => s.replace(/\D/g, '');

app.post('/mock/charges', async (req, reply) => {
  chargeRequests += 1;
  const { reference, card_number } = req.body as any;
  const card = digits(card_number ?? '');

  // Idempotente por reference: retentativa não gera segunda cobrança.
  const existing = charges.get(reference);
  if (existing) {
    replayedCharges += 1;
    return reply.send(serialize(existing));
  }
  createdCharges += 1;

  const charge: Charge = {
    chargeId: `ch_${crypto.randomUUID()}`,
    reference,
    status: 'pending',
  };

  switch (card) {
    case '4242424242424242':
      await sleep(200 + Math.random() * 300);
      charge.status = 'approved';
      break;

    case '4000000000000002':
      charge.status = 'declined';
      charge.declineReason = 'insufficient_funds';
      break;

    case '4000000000009995':
      await sleep(10_000);
      charge.status = 'approved';
      break;

    case '4000000000000119':
      // Aprova INTERNAMENTE e só então explode. A consulta posterior revela
      // a aprovação — é o cenário que obriga o sistema a reconciliar em vez
      // de assumir falha.
      charge.status = 'approved';
      charges.set(reference, charge);
      return reply.code(500).send({ error: 'acquirer_internal_error' });

    default:
      charge.status = 'declined';
      charge.declineReason = 'card_not_supported';
  }

  charges.set(reference, charge);
  return reply.send(serialize(charge));
});

app.get('/mock/charges/by-reference/:reference', async (req, reply) => {
  const { reference } = req.params as any;
  const charge = charges.get(reference);
  if (!charge) return reply.code(404).send({ error: 'not_found' });
  return reply.send(serialize(charge));
});

app.get('/health', async () => ({ ok: true }));

// Observabilidade exclusiva do ambiente de teste/demo. Permite comprovar
// quantas chamadas chegaram ao adquirente sem depender de logs da API.
app.get('/internal/stats', async () => ({
  charge_requests: chargeRequests,
  created_charges: createdCharges,
  replayed_charges: replayedCharges,
  stored_charges: charges.size,
}));

function serialize(c: Charge) {
  return {
    charge_id: c.chargeId,
    reference: c.reference,
    status: c.status,
    decline_reason: c.declineReason ?? null,
  };
}

app.listen({ port: 4001, host: '0.0.0.0' });
