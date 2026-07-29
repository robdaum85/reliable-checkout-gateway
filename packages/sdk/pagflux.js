/**
 * pagflux.js — SDK de embed.
 *
 * Uso pelo lojista:
 *   PagFlux.mount({
 *     container: '#checkout',
 *     sessionId: 'cs_...',
 *     onSucceeded: (e) => {},
 *   });
 */
(function (global) {
  'use strict';

  var EVENTS = ['checkout.loaded', 'payment.processing', 'payment.succeeded', 'payment.failed'];

  function mount(options) {
    var container = typeof options.container === 'string'
      ? document.querySelector(options.container)
      : options.container;

    // Rota do proxy: o iframe aponta para o domínio do próprio lojista. A
    // origem do parent é enviada como candidata; o checkout só a aceita se
    // ela também constar na allowlist retornada pela API.
    var embedBase = options.embedBase || '/pagflux-embed';
    var src = embedBase + '/checkout/' + encodeURIComponent(options.sessionId)
      + '?parent_origin=' + encodeURIComponent(global.location.origin);

    var iframe = document.createElement('iframe');
    iframe.src = src;
    iframe.style.width = '100%';
    iframe.style.height = options.height || '520px';
    iframe.style.border = '0';
    iframe.setAttribute('title', 'Pagamento seguro PagFlux');
    // allow-same-origin é necessário para o checkout falar com a API pela
    // rota de proxy. Vale registrar o que isso custa: combinado com o proxy,
    // o iframe não oferece isolamento algum contra a página do lojista.
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
    container.appendChild(iframe);

    // Validação de origin, lado 1: só aceitamos mensagens da origem que
    // realmente serve o iframe. Com proxy isso é a própria origem da página.
    var expectedOrigin = new URL(src, global.location.href).origin;

    function onMessage(event) {
      if (event.origin !== expectedOrigin) return;
      if (event.source !== iframe.contentWindow) return; // não basta a origem
      var msg = event.data;
      if (!msg || msg.channel !== 'pagflux' || EVENTS.indexOf(msg.type) === -1) return;

      switch (msg.type) {
        case 'checkout.loaded':
          if (options.onLoaded) options.onLoaded(msg.data);
          break;
        case 'payment.processing':
          if (options.onProcessing) options.onProcessing(msg.data);
          break;
        case 'payment.failed':
          if (options.onFailed) options.onFailed(msg.data);
          break;
        case 'payment.succeeded':
          if (options.onSucceeded) options.onSucceeded(msg.data);
          navigateParent(msg.data.success_url);
          break;
      }
    }

    global.addEventListener('message', onMessage);

    return {
      destroy: function () {
        global.removeEventListener('message', onMessage);
        iframe.remove();
      },
    };
  }

  /**
   * A navegação da janela pai acontece AQUI, no SDK, e não com
   * `window.top.location` dentro do iframe. Dois motivos:
   *   1. sem o proxy o iframe é cross-origin e a atribuição direta seria
   *      bloqueada — o SDK funciona nos dois modelos;
   *   2. quem controla a navegação da página deve ser o código do lojista.
   * A URL é validada contra a origem do lojista para que o checkout não
   * possa usar esse canal como redirecionador aberto.
   */
  function navigateParent(successUrl) {
    if (!successUrl) return;
    var target;
    try {
      target = new URL(successUrl, global.location.href);
    } catch (e) {
      return;
    }
    if (target.origin !== global.location.origin) {
      console.warn('[pagflux] success_url fora da origem do lojista; navegação ignorada.');
      return;
    }
    global.location.assign(target.href);
  }

  global.PagFlux = { mount: mount };
})(window);
