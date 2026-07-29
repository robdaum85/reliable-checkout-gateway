import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Checkout } from '../src/Checkout';

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  getLatestPayment: vi.fn(),
  getPayment: vi.fn(),
  postPayment: vi.fn(),
}));

const channel = vi.hoisted(() => ({ emit: vi.fn() }));

vi.mock('../src/api', () => api);
vi.mock('../src/postMessage', () => ({
  createChannel: () => channel,
  resolveParentOrigin: () => 'http://localhost:3000',
}));

const session = {
  session_id: 'cs_ui',
  amount: 15_990,
  currency: 'BRL',
  order_id: 'order-ui',
  success_url: 'http://localhost:3000/obrigado',
  status: 'open',
  expires_at: '2099-01-01T00:00:00.000Z',
  embed_origins: ['http://localhost:3000'],
};

const ok = <T,>(data: T, status = 200) => ({ ok: true as const, status, data });

async function fillCard(number = '4242 4242 4242 4242') {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Número do cartão'), number);
  await user.type(screen.getByLabelText('Nome impresso no cartão'), 'Cliente Teste');
  await user.type(screen.getByLabelText('Validade'), '12/30');
  return user;
}

describe('seis estados obrigatórios do checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    api.getSession.mockResolvedValue(ok(session));
    api.getLatestPayment.mockResolvedValue(ok(null));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('mantém carregamento sem formulário enquanto a sessão não responde', () => {
    api.getSession.mockReturnValue(new Promise(() => undefined));
    render(<Checkout sessionId={session.session_id} />);

    expect(screen.getByText('Carregando cobrança…')).toBeVisible();
    expect(screen.queryByRole('button', { name: /pagar/i })).not.toBeInTheDocument();
    expect(api.postPayment).not.toHaveBeenCalled();
  });

  it('renderiza valor, campos acessíveis e formulário habilitado', async () => {
    render(<Checkout sessionId={session.session_id} />);

    expect(await screen.findByText('R$ 159,90')).toBeVisible();
    expect(screen.getByLabelText('Número do cartão')).toBeVisible();
    expect(screen.getByLabelText('Nome impresso no cartão')).toBeVisible();
    expect(screen.getByLabelText('Validade')).toBeVisible();
    const button = screen.getByRole('button', { name: /Pagar R\$\s*159,90/ });
    expect(button).toBeDisabled();

    await fillCard();
    expect(button).toBeEnabled();
  });

  it('mostra processamento, bloqueia reenvio e mantém a key no 202/polling', async () => {
    api.postPayment.mockResolvedValue(ok({
      id: 'pay_processing',
      status: 'processing',
      failure_reason: null,
    }, 202));
    api.getPayment.mockResolvedValue(ok({
      id: 'pay_processing',
      status: 'processing',
      failure_reason: null,
    }));
    render(<Checkout sessionId={session.session_id} />);
    await screen.findByRole('button', { name: /pagar/i });
    const user = await fillCard();

    await user.dblClick(screen.getByRole('button', { name: /pagar/i }));

    expect(await screen.findByRole('progressbar', { name: 'Processando pagamento' }))
      .toBeVisible();
    expect(api.postPayment).toHaveBeenCalledTimes(1);
    const stored = sessionStorage.getItem(`pagflux:ik:${session.session_id}`);
    expect(stored).toContain('"key"');
    expect(channel.emit).toHaveBeenCalledWith('payment.processing', {});

    await waitFor(() => expect(api.getPayment).toHaveBeenCalledWith('pay_processing'), {
      timeout: 1_500,
    });
    expect(api.postPayment).toHaveBeenCalledTimes(1);
  });

  it('mostra sucesso e emite evento seguro para o SDK do parent', async () => {
    api.postPayment.mockResolvedValue(ok({
      id: 'pay_ok',
      status: 'succeeded',
      failure_reason: null,
    }));
    render(<Checkout sessionId={session.session_id} />);
    await screen.findByRole('button', { name: /pagar/i });
    const user = await fillCard();
    await user.click(screen.getByRole('button', { name: /pagar/i }));

    expect(await screen.findByText('Pagamento aprovado')).toBeVisible();
    expect(screen.queryByRole('button', { name: /pagar/i })).not.toBeInTheDocument();
    expect(channel.emit).toHaveBeenCalledWith('payment.succeeded', {
      session_id: session.session_id,
      success_url: session.success_url,
    });
  });

  it('traduz insufficient_funds e usa nova key na tentativa seguinte', async () => {
    api.postPayment
      .mockResolvedValueOnce(ok({
        id: 'pay_declined',
        status: 'failed',
        failure_reason: 'insufficient_funds',
      }))
      .mockResolvedValueOnce(ok({
        id: 'pay_ok_after_decline',
        status: 'succeeded',
        failure_reason: null,
      }));
    render(<Checkout sessionId={session.session_id} />);
    await screen.findByRole('button', { name: /pagar/i });
    const user = await fillCard('4000 0000 0000 0002');
    await user.click(screen.getByRole('button', { name: /pagar/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Saldo insuficiente. Tente outro cartão.',
    );
    const firstKey = api.postPayment.mock.calls[0][0];
    const number = screen.getByLabelText('Número do cartão');
    await user.clear(number);
    await user.type(number, '4242 4242 4242 4242');
    await user.click(screen.getByRole('button', { name: /pagar/i }));

    await screen.findByText('Pagamento aprovado');
    expect(api.postPayment.mock.calls[1][0]).not.toBe(firstKey);
  });

  it('mostra estado expirado sem formulário ou chamada de pagamento', async () => {
    api.getSession.mockResolvedValue(ok({ ...session, status: 'expired' }));
    render(<Checkout sessionId={session.session_id} />);

    expect(await screen.findByText('Cobrança expirada')).toBeVisible();
    expect(screen.getByText(/não pode mais ser paga/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: /pagar/i })).not.toBeInTheDocument();
    expect(api.postPayment).not.toHaveBeenCalled();
  });
});
