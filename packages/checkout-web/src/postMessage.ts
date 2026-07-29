/**
 * Canal do checkout para a página do lojista.
 *
 * Validação de origin, lado 2: nunca usamos '*' como targetOrigin. O alvo
 * é uma das origens que a API registrou para este lojista — não algo
 * derivado de `document.referrer`, que a página pai controla e portanto não
 * serve como fonte de verdade.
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

export function resolveParentOrigin(allowed: string[]): string | null {
  if (window.parent === window) return null; // não estamos embarcados
  if (allowed.includes(window.location.origin)) return window.location.origin; // proxy
  return allowed[0] ?? null;
}

export function createChannel(parentOrigin: string | null) {
  return {
    emit(type: ChannelEvent, data: Record<string, unknown> = {}) {
      if (!parentOrigin || window.parent === window) return;
      window.parent.postMessage({ channel: 'pagflux', type, data }, parentOrigin);
    },
  };
}
