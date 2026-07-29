const merchantOrigin = process.env.MERCHANT_ORIGIN ?? 'http://localhost:3000';

async function expectOk(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} respondeu ${response.status}`);
  return response;
}

const product = await expectOk(`${merchantOrigin}/produto`);
const productHtml = await product.text();
const sessionId = productHtml.match(/Session:\s*(cs_[0-9a-f-]+)/i)?.[1];
if (!sessionId || !productHtml.includes('window.PagFlux.mount')) {
  throw new Error('Produto não contém uma sessão e a montagem do SDK');
}

const sdk = await expectOk(`${merchantOrigin}/pagflux-sdk/pagflux.js`);
const sdkBody = await sdk.text();
if (!sdkBody.includes('global.PagFlux = { mount: mount }')) {
  throw new Error('SDK servido não exporta PagFlux.mount');
}

const checkoutUrl = `${merchantOrigin}/pagflux-embed/checkout/${sessionId}`;
const checkout = await expectOk(checkoutUrl);
const checkoutHtml = await checkout.text();
const csp = checkout.headers.get('content-security-policy') ?? '';
if (!csp.includes('frame-ancestors') || !csp.includes(merchantOrigin)) {
  throw new Error(`CSP de framing inesperada: ${csp}`);
}

const assetPaths = [...checkoutHtml.matchAll(/(?:src|href)="([^"]+\/assets\/[^"]+)"/g)]
  .map((match) => match[1]);
if (assetPaths.length < 2) throw new Error('HTML não referencia JS e CSS do checkout');

const assets = [];
for (const assetPath of assetPaths) {
  const url = new URL(assetPath, checkoutUrl).href;
  const response = await expectOk(url);
  assets.push({
    url,
    status: response.status,
    content_type: response.headers.get('content-type'),
  });
}

console.log(JSON.stringify({
  session_id: sessionId,
  product: product.status,
  sdk: sdk.status,
  checkout: checkout.status,
  csp,
  assets,
}, null, 2));
