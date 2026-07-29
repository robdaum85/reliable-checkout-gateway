/**
 * Cliente HTTP do checkout.
 *
 * A base é DERIVADA do caminho em que a página foi servida, e não fixada em
 * build. Atrás do proxy o documento está em
 * `/pagflux-embed/checkout/cs_...` e as chamadas precisam sair como
 * `/pagflux-embed/v1/payments`; servido direto pela PagFlux, o prefixo é
 * vazio. Uma URL absoluta para a origem da PagFlux funcionaria no modelo
 * direto e quebraria atrás do proxy (CORS, e o ponto do proxy é justamente
 * o navegador não ver a PagFlux).
 */
export const apiBase = (() => {
  const marker = '/checkout/';
  const i = window.location.pathname.indexOf(marker);
  return i > 0 ? window.location.pathname.slice(0, i) : '';
})();

export type Session = {
  session_id: string;
  amount: number;
  currency: string;
  order_id: string;
  success_url: string;
  status: 'open' | 'completed' | 'expired';
  expires_at: string;
  embed_origins: string[];
};

export type Payment = {
  id: string;
  status: 'pending' | 'processing' | 'succeeded' | 'failed';
  failure_reason: string | null;
};

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string }
  /** rede caiu / timeout: NÃO sabemos se o servidor recebeu */
  | { ok: 'unknown'; status: 0 };

async function request<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${apiBase}${path}`, init);
  } catch {
    return { ok: 'unknown', status: 0 };
  }

  const body = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, status: res.status, data: body as T };
  return {
    ok: false,
    status: res.status,
    code: (body as any).error ?? 'unknown_error',
    message: (body as any).message ?? 'Não foi possível concluir o pagamento.',
  };
}

export const getSession = (id: string) =>
  request<Session>(`/v1/checkout-sessions/${encodeURIComponent(id)}`);

/** Estado do pagamento mais recente da sessão — usado na retomada após refresh. */
export const getLatestPayment = (id: string) =>
  request<Payment | null>(`/v1/checkout-sessions/${encodeURIComponent(id)}/payment`);

export const getPayment = (id: string) =>
  request<Payment>(`/v1/payments/${encodeURIComponent(id)}`);

export function postPayment(
  idempotencyKey: string,
  body: { session_id: string; card_number: string; holder_name: string; exp: string },
) {
  return request<Payment>('/v1/payments', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify(body),
  });
}
