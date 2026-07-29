import crypto from 'node:crypto';

/**
 * Assinatura no formato "t=<unix>,v1=<hmac>", inspirada no padrão de
 * mercado. O timestamp entra DENTRO do payload assinado — se ficasse
 * fora, um atacante poderia alterá-lo e replayar indefinidamente.
 */
export function sign(rawBody: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const signed = `${timestamp}.${rawBody}`;
  const mac = crypto.createHmac('sha256', secret).update(signed).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export function verify(
  rawBody: string,
  header: string,
  secret: string,
  toleranceSeconds = 300,
): { ok: true } | { ok: false; reason: string } {
  const parts = Object.fromEntries(
    header.split(',').map((p) => p.split('=').map((s) => s.trim()) as [string, string]),
  );
  const t = Number(parts.t);
  if (!t || !parts.v1) return { ok: false, reason: 'malformed_signature_header' };

  const age = Math.abs(Math.floor(Date.now() / 1000) - t);
  if (age > toleranceSeconds) return { ok: false, reason: 'timestamp_outside_tolerance' };

  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1, 'hex');
  // timingSafeEqual joga se os tamanhos diferem — checar antes.
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}
