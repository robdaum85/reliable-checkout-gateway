const BASE = process.env.PROVIDER_URL ?? 'http://mock-acquirer:4001';

export class ProviderUnavailable extends Error {}

export type ChargeResult = {
  chargeId: string;
  approved: boolean;
  declineReason?: string;
};

export async function chargeProvider(args: {
  reference: string; cardNumber: string; amountCents: number;
}): Promise<ChargeResult> {
  const res = await fetch(`${BASE}/mock/charges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      reference: args.reference,       // idempotência do lado do adquirente
      card_number: args.cardNumber,
      amount_cents: args.amountCents,
    }),
  });

  if (res.status >= 500) throw new ProviderUnavailable(`provider_${res.status}`);
  const data = await res.json();
  return {
    chargeId: data.charge_id,
    approved: data.status === 'approved',
    declineReason: data.decline_reason,
  };
}

export async function getCharge(reference: string): Promise<
  { chargeId: string; status: 'approved' | 'declined' | 'pending'; declineReason?: string } | null
> {
  const res = await fetch(`${BASE}/mock/charges/by-reference/${encodeURIComponent(reference)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new ProviderUnavailable(`provider_${res.status}`);
  const d = await res.json();
  return { chargeId: d.charge_id, status: d.status, declineReason: d.decline_reason };
}
