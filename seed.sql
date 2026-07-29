INSERT INTO merchants (id, name, webhook_url, webhook_secret, allowed_origins)
VALUES (
  'mrc_123',
  'Loja Exemplo',
  'http://merchant-demo:3000/webhooks/pagflux',
  'whsec_demo_do_not_use_in_prod',
  ARRAY['http://localhost:3000']
) ON CONFLICT (id) DO NOTHING;
