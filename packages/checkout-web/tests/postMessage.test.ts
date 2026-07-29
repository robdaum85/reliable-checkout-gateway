// @vitest-environment node
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createChannel, resolveParentOrigin } from '../src/postMessage';

function checkoutWindow(origin = 'https://checkout.test') {
  const parent = { postMessage: vi.fn() };
  const fakeWindow = {
    parent,
    location: { origin, search: '' },
  };
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', { referrer: '' });
  return { fakeWindow, parent };
}

describe('postMessage do checkout', () => {
  it('seleciona a origem solicitada quando ela está na allowlist', () => {
    checkoutWindow();
    expect(
      resolveParentOrigin(
        ['https://merchant-a.test', 'https://merchant-b.test'],
        'https://merchant-b.test',
      ),
    ).toBe('https://merchant-b.test');
  });

  it('não usa a primeira origem como fallback quando o parent não é conhecido', () => {
    checkoutWindow();
    expect(
      resolveParentOrigin(
        ['https://merchant-a.test', 'https://merchant-b.test'],
        'https://attacker.test',
      ),
    ).toBeNull();
  });

  it('aceita o referrer somente quando ele também consta na allowlist', () => {
    checkoutWindow();
    vi.stubGlobal('document', { referrer: 'https://merchant-b.test/product' });
    expect(
      resolveParentOrigin(['https://merchant-a.test', 'https://merchant-b.test']),
    ).toBe('https://merchant-b.test');
  });

  it('envia apenas para o targetOrigin selecionado, nunca para *', () => {
    const { parent } = checkoutWindow();
    const channel = createChannel('https://merchant.test');

    channel.emit('payment.succeeded', { payment_id: 'pay_1' });

    expect(parent.postMessage).toHaveBeenCalledWith(
      {
        channel: 'pagflux',
        type: 'payment.succeeded',
        data: { payment_id: 'pay_1' },
      },
      'https://merchant.test',
    );
  });
});

describe('postMessage recebido pelo SDK do merchant', () => {
  it('exige origin, source, channel e tipo válidos', () => {
    const source = fs.readFileSync(
      new URL('../../sdk/pagflux.js', import.meta.url),
      'utf8',
    );
    const childWindow = {};
    const iframe = {
      src: '',
      style: {},
      contentWindow: childWindow,
      setAttribute: vi.fn(),
      remove: vi.fn(),
    };
    const container = { appendChild: vi.fn() };
    let messageHandler: (event: any) => void = () => {};
    const assign = vi.fn();
    const onSucceeded = vi.fn();
    const fakeWindow: any = {
      location: {
        href: 'https://merchant.test/produto',
        origin: 'https://merchant.test',
        assign,
      },
      addEventListener: vi.fn((type, handler) => {
        if (type === 'message') messageHandler = handler;
      }),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      querySelector: vi.fn(() => container),
      createElement: vi.fn(() => iframe),
    };

    new Function('window', 'document', source)(fakeWindow, fakeDocument);
    fakeWindow.PagFlux.mount({
      container,
      sessionId: 'cs_1',
      onSucceeded,
    });

    const validData = {
      channel: 'pagflux',
      type: 'payment.succeeded',
      data: { success_url: 'https://merchant.test/obrigado' },
    };
    messageHandler({
      origin: 'https://attacker.test',
      source: childWindow,
      data: validData,
    });
    messageHandler({
      origin: 'https://merchant.test',
      source: {},
      data: validData,
    });
    messageHandler({
      origin: 'https://merchant.test',
      source: childWindow,
      data: { ...validData, type: 'unknown.event' },
    });
    expect(onSucceeded).not.toHaveBeenCalled();

    messageHandler({
      origin: 'https://merchant.test',
      source: childWindow,
      data: validData,
    });
    expect(onSucceeded).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('https://merchant.test/obrigado');
  });
});
