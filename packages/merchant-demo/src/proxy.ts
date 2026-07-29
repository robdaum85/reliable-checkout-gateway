import type { Express, Request, Response } from 'express';

const PAGFLUX_ORIGIN = process.env.PAGFLUX_ORIGIN ?? 'http://api:4000';
const MERCHANT_ORIGIN = process.env.MERCHANT_ORIGIN ?? 'http://localhost:3000';

/**
 * ====================================================================
 * PROXY EMBED — /pagflux-embed/*
 *
 * Repassa requisições para a PagFlux mantendo, no navegador, a ilusão de
 * que o checkout é servido pelo domínio do lojista.
 *
 * A CONSEQUÊNCIA CENTRAL (análise completa no README):
 * o iframe passa a ser SAME-ORIGIN com a página do lojista. Todo o modelo
 * de isolamento do iframe some junto. O JS do lojista pode alcançar
 * `iframe.contentDocument` e ler o campo do cartão enquanto o comprador
 * digita. Nenhum header configurado aqui muda isso — é uma propriedade da
 * topologia, não da configuração.
 * ====================================================================
 */
export function registerProxy(app: Express) {
  app.all('/pagflux-embed/*', async (req: Request, res: Response) => {
    const upstreamPath = req.params[0];
    const url = new URL(`/${upstreamPath}`, PAGFLUX_ORIGIN);
    url.search = new URL(req.url, 'http://x').search;

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      // hop-by-hop e host não podem atravessar o proxy
      if (['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) continue;
      if (typeof v === 'string') headers[k] = v;
    }
    // Sem isso a PagFlux não sabe quem é o lojista real por trás do proxy.
    headers['x-forwarded-host'] = req.headers.host ?? '';
    headers['x-forwarded-proto'] = req.protocol;

    const upstream = await fetch(url, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
      redirect: 'manual',
    });

    upstream.headers.forEach((value, key) => {
      if (['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) return;

      // frame-ancestors da PagFlux lista a origem do LOJISTA. Como o
      // documento agora É servido pela origem do lojista, a diretiva vira
      // efetivamente same-origin — passa a proteger contra terceiros
      // enquadrarem a página do lojista, e não mais contra o lojista.
      // Repassamos assim mesmo: ainda barra um site externo que tente
      // embarcar loja.exemplo.com/pagflux-embed/... diretamente.
      if (key === 'content-security-policy') {
        res.setHeader(key, value);
        return;
      }

      // Cookies emitidos pela PagFlux vêm com Domain da origem dela e
      // seriam descartados pelo navegador sob o domínio do lojista.
      // Reescrevemos removendo o Domain para que valem como host-only.
      if (key === 'set-cookie') {
        res.append('set-cookie', value.replace(/;\s*Domain=[^;]+/i, ''));
        return;
      }

      res.setHeader(key, value);
    });

    res.status(upstream.status);

    const contentType = upstream.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      // Rede de segurança apenas. A solução primária é o build do checkout
      // usar `base: './'` (vite.config.ts), de modo que os assets já saem
      // com caminho relativo e resolvem sob qualquer prefixo de proxy.
      // Reescrever HTML por regex é frágil e some no dia em que alguém
      // gerar uma URL por JS — por isso não é a defesa principal.
      const html = await upstream.text();
      res.send(html.replace(/(src|href)="\/(?!pagflux-embed)/g, `$1="/pagflux-embed/`));
      return;
    }

    res.send(Buffer.from(await upstream.arrayBuffer()));
  });
}

export { MERCHANT_ORIGIN };
