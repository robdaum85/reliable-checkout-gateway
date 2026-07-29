# DEMO

1. Suba os serviços:

```bash
docker compose up --build
```

2. Crie uma sessão:

```bash
curl -X POST http://localhost:4000/v1/checkout-sessions \
  -H 'content-type: application/json' \
  -d '{
    "merchant_id": "mrc_123",
    "amount": 15990,
    "currency": "BRL",
    "order_id": "pedido-demo",
    "success_url": "http://localhost:3000/obrigado"
  }'
```

3. Abra a loja em http://localhost:3000/produto e pague com o cartão desejado.

4. Verifique o estado do pedido no banco ou nos logs do merchant-demo.
