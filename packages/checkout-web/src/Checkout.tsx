import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getSession, getLatestPayment, getPayment, postPayment,
  type Session, type Payment,
} from './api';
import { useIdempotencyKey, fingerprintOf } from './useIdempotencyKey';
import { createChannel, resolveParentOrigin } from './postMessage';

/**
 * ====================================================================
 * SEIS ESTADOS. A máquina é explícita porque metade dos bugs de checkout
 * nasce de estados combinados por acidente ("carregando E com erro").
 *
 *   loading   → busca a sessão / retoma tentativa interrompida
 *   form      → aguardando os dados
 *   processing→ requisição em voo OU polling de um pagamento em aberto
 *   succeeded → terminal; a janela PAI navega
 *   failed    → recusa com motivo; permite nova tentativa
 *   expired   → terminal; sessão não é mais pagável
 * ====================================================================
 */
type UiState =
  | { name: 'loading' }
  | { name: 'form'; notice?: string }
  | { name: 'processing'; paymentId?: string }
  | { name: 'succeeded' }
  | { name: 'failed'; reason: string }
  | { name: 'expired' };

const DECLINE_MESSAGES: Record<string, string> = {
  insufficient_funds: 'Saldo insuficiente. Tente outro cartão.',
  card_not_supported: 'Cartão não aceito. Tente outro cartão.',
  no_charge_at_acquirer: 'A cobrança não foi concluída. Tente novamente.',
};

export function Checkout({ sessionId }: { sessionId: string }) {
  const [ui, setUi] = useState<UiState>({ name: 'loading' });
  const [session, setSession] = useState<Session | null>(null);
  const [card, setCard] = useState({ number: '', holder: '', exp: '' });

  const { keyFor, rotate, clear, hadAttempt } = useIdempotencyKey(sessionId);
  const channel = useRef(createChannel(null));
  const pollTimer = useRef<number | null>(null);

  // ---------------------------------------------------------------
  // Montagem: carrega a sessão e RETOMA uma tentativa interrompida.
  //
  // A retomada é feita por CONSULTA de estado, nunca reenviando o POST.
  // Depois de um refresh não temos mais o número do cartão — e guardá-lo
  // para poder reenviar seria trocar uma cobrança dupla por PAN em
  // sessionStorage, um negócio ruim. Perguntamos ao servidor qual foi o
  // desfecho em vez de tentar reconstruí-lo.
  // ---------------------------------------------------------------
  useEffect(() => {
    let alive = true;

    (async () => {
      const res = await getSession(sessionId);
      if (!alive) return;
      if (!res.ok) {
        setUi({ name: 'failed', reason: 'Não foi possível carregar esta cobrança.' });
        return;
      }

      const s = res.data;
      setSession(s);
      const requestedParentOrigin =
        new URLSearchParams(window.location.search).get('parent_origin');
      channel.current = createChannel(
        resolveParentOrigin(s.embed_origins, requestedParentOrigin),
      );
      channel.current.emit('checkout.loaded', { session_id: s.session_id, amount: s.amount });

      if (s.status === 'expired') return setUi({ name: 'expired' });
      if (s.status === 'completed') {
        clear();
        return finishSucceeded(s);
      }

      // Havia tentativa em curso? Descobrir em que pé ela ficou.
      if (hadAttempt()) {
        const last = await getLatestPayment(sessionId);
        if (!alive) return;
        if (last.ok && last.data) {
          const p = last.data;
          if (p.status === 'processing' || p.status === 'pending') {
            setUi({ name: 'processing', paymentId: p.id });
            channel.current.emit('payment.processing', { payment_id: p.id });
            startPolling(p.id, s);
            return;
          }
          if (p.status === 'succeeded') { clear(); return finishSucceeded(s); }
          if (p.status === 'failed') return declineTo(p.failure_reason);
        }
        // Nenhum pagamento no servidor: a requisição nunca chegou. A key
        // guardada continua válida e será reusada no próximo submit.
        setUi({ name: 'form', notice: 'Sua tentativa anterior não foi concluída. Você pode tentar de novo com segurança.' });
        return;
      }

      setUi({ name: 'form' });
    })();

    return () => {
      alive = false;
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, [sessionId]);

  // ---------------------------------------------------------------
  // Polling de pagamento em aberto (cartões 9995 e 0119, e retomada).
  // Backoff simples: o 9995 leva 10s e o 0119 depende do reconciliador.
  // ---------------------------------------------------------------
  const startPolling = useCallback((paymentId: string, s: Session, attempt = 0) => {
    const delay = Math.min(1000 * 1.4 ** attempt, 5000);
    pollTimer.current = window.setTimeout(async () => {
      const res = await getPayment(paymentId);
      if (!res.ok) return startPolling(paymentId, s, attempt + 1);

      const p = res.data;
      if (p.status === 'succeeded') { clear(); return finishSucceeded(s); }
      if (p.status === 'failed') return declineTo(p.failure_reason);
      startPolling(paymentId, s, attempt + 1);
    }, delay);
  }, []);

  function finishSucceeded(s: Session) {
    setUi({ name: 'succeeded' });
    // O SDK na página do lojista é quem navega a janela pai. Aqui não
    // usamos window.top.location: sem o proxy o iframe é cross-origin e a
    // atribuição seria bloqueada — o mesmo build precisa funcionar nos dois
    // modelos de embed.
    channel.current.emit('payment.succeeded', {
      session_id: s.session_id,
      success_url: s.success_url,
    });
  }

  function declineTo(reason: string | null) {
    const message = DECLINE_MESSAGES[reason ?? ''] ?? 'Pagamento não autorizado.';
    // Recusa é desfecho definitivo: a key é descartada para que o comprador
    // possa tentar outro cartão sem receber o replay desta recusa.
    rotate();
    setUi({ name: 'failed', reason: message });
    channel.current.emit('payment.failed', { reason });
  }

  // ---------------------------------------------------------------
  // Submit
  // ---------------------------------------------------------------
  async function pay() {
    if (!session || ui.name === 'processing') return;

    const key = keyFor(fingerprintOf(card));
    const payload = {
      session_id: session.session_id,
      card_number: card.number.replace(/\s/g, ''),
      holder_name: card.holder,
      exp: card.exp,
    };

    setUi({ name: 'processing' });
    channel.current.emit('payment.processing', {});

    const res = await postPayment(key, payload);

    // Rede caiu: NÃO sabemos se o servidor recebeu. Consultar é a única
    // ação segura — tentar de novo às cegas é como se cobra duas vezes.
    if (res.ok === 'unknown') {
      const last = await getLatestPayment(session.session_id);
      if (last.ok && last.data) {
        if (last.data.status === 'succeeded') { clear(); return finishSucceeded(session); }
        if (last.data.status === 'failed') return declineTo(last.data.failure_reason);
        return startPolling(last.data.id, session);
      }
      return setUi({ name: 'form', notice: 'Falha de conexão. Sua tentativa não foi enviada — pode tentar de novo.' });
    }

    if (res.ok) {
      const p = res.data;
      if (p.status === 'succeeded') { clear(); return finishSucceeded(session); }
      if (p.status === 'failed') return declineTo(p.failure_reason);
      // 202: adquirente indisponível após possível aprovação (cartão 0119).
      // O desfecho existe, só ainda não é conhecido — nunca mostramos falha aqui.
      setUi({ name: 'processing', paymentId: p.id });
      return startPolling(p.id, session);
    }

    switch (res.code) {
      case 'request_in_progress':
        // 409: a primeira chegou e está rodando. Espera e consulta —
        // com a MESMA key, que continua guardada.
        setUi({ name: 'processing' });
        pollTimer.current = window.setTimeout(() => pay(), 1500);
        return;

      case 'session_expired':
        return setUi({ name: 'expired' });

      case 'session_already_paid':
        clear();
        return finishSucceeded(session);

      case 'idempotency_key_reuse':
        // Defensivo: fingerprint deveria ter evitado. Descarta e refaz uma vez.
        rotate();
        return pay();

      default:
        return setUi({ name: 'form', notice: res.message });
    }
  }

  // ---------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------
  if (ui.name === 'loading') {
    return <Shell><p className="muted">Carregando cobrança…</p></Shell>;
  }

  if (ui.name === 'expired') {
    return (
      <Shell>
        <h1>Cobrança expirada</h1>
        <p className="muted">Esta cobrança passou do prazo e não pode mais ser paga. Volte à loja para gerar uma nova.</p>
      </Shell>
    );
  }

  if (ui.name === 'succeeded') {
    return (
      <Shell>
        <h1>Pagamento aprovado</h1>
        <p className="muted">Redirecionando para a loja…</p>
      </Shell>
    );
  }

  if (ui.name === 'processing') {
    return (
      <Shell>
        <h1>Processando pagamento</h1>
        <p className="muted">Não feche nem recarregue esta página. Se recarregar, retomamos de onde parou.</p>
        <div className="bar" role="progressbar" aria-label="Processando pagamento" />
      </Shell>
    );
  }

  const notice = ui.name === 'form' ? ui.notice : undefined;
  const failure = ui.name === 'failed' ? ui.reason : undefined;

  return (
    <Shell>
      <header className="amount">
        <span className="muted">Total</span>
        <strong>{formatAmount(session)}</strong>
      </header>

      {failure && <p className="alert" role="alert">{failure}</p>}
      {notice && <p className="notice">{notice}</p>}

      {/* Sem <form>: o submit é controlado por handler, para que nenhum
          Enter acidental dispare uma segunda requisição por caminho
          alternativo ao botão. */}
      <label>
        Número do cartão
        <input
          inputMode="numeric" autoComplete="cc-number" placeholder="4242 4242 4242 4242"
          value={card.number}
          onChange={(e) => setCard({ ...card, number: e.target.value })}
        />
      </label>

      <label>
        Nome impresso no cartão
        <input
          autoComplete="cc-name" value={card.holder}
          onChange={(e) => setCard({ ...card, holder: e.target.value })}
        />
      </label>

      <label>
        Validade
        <input
          placeholder="MM/AA" autoComplete="cc-exp" value={card.exp}
          onChange={(e) => setCard({ ...card, exp: e.target.value })}
        />
      </label>

      <button onClick={pay} disabled={card.number.replace(/\D/g, '').length < 13}>
        Pagar {formatAmount(session)}
      </button>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <main className="checkout">{children}</main>;
}

function formatAmount(s: Session | null): string {
  if (!s) return '';
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: s.currency })
    .format(s.amount / 100);
}
