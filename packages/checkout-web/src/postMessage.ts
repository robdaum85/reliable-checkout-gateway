/**
 * Canal do checkout para a página do lojista.
 *
 * Validação de origin, lado 2: nunca usamos '*' como targetOrigin. O alvo
 * é uma das origens que a API registrou para este lojista. A origem enviada
 * pelo SDK e o `document.referrer` são apenas candidatos: ambos precisam
 * pertencer à allowlist do servidor.
 *
 * Atrás do proxy, a origem do pai é a própria origem deste documento e a
 * checagem se torna trivial. Ela é mantida porque o mesmo build precisa
 * funcionar no modelo de iframe direto, onde ela é a única barreira.
 */
export type ChannelEvent =
  | 'checkout.loaded'
  | 'payment.processing'
  | 'payment.succeeded'
  | 'payment.failed';

export function resolveParentOrigin(
  allowed: string[],
  requestedOrigin: string | null = null,
): string | null {
  if (window.parent === window) return null; // não estamos embarcados
  if (allowed.includes(window.location.origin)) return window.location.origin; // proxy
  if (requestedOrigin && allowed.includes(requestedOrigin)) return requestedOrigin;

  // Fallback para embed direto sem o SDK atualizado. O referrer nunca é
  // aceito sozinho: ele precisa estar na allowlist entregue pela API.
  try {
    const referrerOrigin = new URL(document.referrer).origin;
    if (allowed.includes(referrerOrigin)) return referrerOrigin;
  } catch {
    // referrer ausente ou inválido: não envia para uma origem por tentativa.
  }
  return null;
}

export function createChannel(parentOrigin: string | null) {
  return {
    emit(type: ChannelEvent, data: Record<string, unknown> = {}) {
      if (!parentOrigin || window.parent === window) return;
      window.parent.postMessage({ channel: 'pagflux', type, data }, parentOrigin);
    },
  };
}
