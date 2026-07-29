/**
 * ====================================================================
 * CICLO DE VIDA DA IDEMPOTENCY-KEY NO FRONTEND
 *
 * Regra: uma key representa UMA INTENÇÃO DE PAGAR — um par
 * (sessão, meio de pagamento) — e não uma requisição HTTP. Enquanto a
 * intenção for a mesma, a key é a mesma, por quantas tentativas forem
 * necessárias.
 *
 *  criada   — no primeiro submit
 *  guardada — sessionStorage, indexada por session_id, junto com um
 *             fingerprint do payload. localStorage seria pior (vaza entre
 *             abas, persiste após fechar); estado do React seria inútil,
 *             pois some no refresh — exatamente o caso a cobrir
 *  reusada  — erro de rede, timeout e 409. Nos três não sabemos se a
 *             primeira requisição chegou ao servidor; repetir com a mesma
 *             key é a única forma segura de descobrir
 *  renovada — quando o FINGERPRINT MUDA (o comprador trocou de cartão:
 *             outra intenção) ou após recusa definitiva. Reusar a key aqui
 *             devolveria o replay da recusa anterior para sempre
 *  apagada  — no sucesso
 *
 * O fingerprint é derivado, não os dados do cartão: últimos 4 dígitos +
 * validade + nome. Suficiente para detectar troca de cartão sem guardar
 * PAN em storage do navegador.
 *
 * Botão desabilitado cobre clique duplo e mais nada — refresh, aba
 * duplicada e botão "voltar" passam por cima dele. A garantia real é esta.
 * ====================================================================
 */
import { useCallback } from 'react';

type Stored = { key: string; fingerprint: string };

const storageKey = (sessionId: string) => `pagflux:ik:${sessionId}`;

export function fingerprintOf(card: { number: string; exp: string; holder: string }): string {
  const digits = card.number.replace(/\D/g, '');
  return `${digits.slice(-4)}|${card.exp}|${card.holder.trim().toLowerCase()}`;
}

function read(sessionId: string): Stored | null {
  const raw = sessionStorage.getItem(storageKey(sessionId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Stored;
  } catch {
    return null;
  }
}

export function useIdempotencyKey(sessionId: string) {
  /**
   * Devolve a key para esta tentativa. Mesmo fingerprint → mesma key.
   * Fingerprint diferente → key nova, porque é outra intenção de pagamento.
   */
  const keyFor = useCallback(
    (fingerprint: string): string => {
      const stored = read(sessionId);
      if (stored && stored.fingerprint === fingerprint) return stored.key;

      const fresh: Stored = { key: crypto.randomUUID(), fingerprint };
      sessionStorage.setItem(storageKey(sessionId), JSON.stringify(fresh));
      return fresh.key;
    },
    [sessionId],
  );

  /** Descarta a key atual — recusa definitiva ou 422 defensivo. */
  const rotate = useCallback(() => {
    sessionStorage.removeItem(storageKey(sessionId));
  }, [sessionId]);

  /** Havia uma tentativa em curso quando a página foi recarregada? */
  const hadAttempt = useCallback(() => read(sessionId) !== null, [sessionId]);

  return { keyFor, rotate, clear: rotate, hadAttempt };
}
