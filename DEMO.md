# Demonstração

## 1. Instalar e subir a stack

```bash
npm ci
npm run build
npm run compose:up
```

Confirme que os quatro containers estão ativos e o banco está saudável:

```bash
docker compose ps
```

## 2. Gates automatizados

```bash
npm test
npm run test:ui
npm run test:e2e
npm run validate:embed
npm run validate:cards
npm run stress
```

- `validate:embed`: produto, SDK, iframe proxied, CSP, JavaScript e CSS;
- `validate:cards`: quatro cartões, banco, reconciliação, outbox e merchant;
- `stress`: 50 requisições com chave igual e 50 com chaves diferentes.
- `test:ui`: seis estados obrigatórios do checkout;
- `test:e2e`: Chromium real, iframe, pagamento, SDK e navegação do parent.

## 3. Fluxo feliz no navegador

1. Abra http://localhost:3000/produto.
2. Anote a linha `Session: cs_...` e confirme que o formulário aparece no
   iframe `Pagamento seguro PagFlux`.
3. Preencha:
   - cartão: `4242 4242 4242 4242`;
   - nome: `Cliente Teste`;
   - validade: `12/30`.
4. Clique em **Pagar R$ 159,90**.
5. Observe `Processando pagamento`.
6. Confirme que a janela principal, não apenas o iframe, navega para
   `http://localhost:3000/obrigado`.
7. Confirme o texto `Pagamento confirmado, obrigado!`.

O mesmo roteiro é automatizado por `npm run test:e2e`, que também exige uma
única chamada ao provider, pagamento `succeeded`, sessão `completed`, outbox
`delivered` e pedido `paid` no merchant.

## 4. Outros cartões

Repita o fluxo com:

| Cartão | O que observar |
|---|---|
| `4000 0000 0000 0002` | recusa por saldo insuficiente e possibilidade de tentar outro cartão |
| `4000 0000 0000 9995` | estado de processamento por aproximadamente 10 segundos |
| `4000 0000 0000 0119` | resposta inicial em processamento e conclusão por reconciliação |

Para forçar os jobs sem aguardar os intervalos:

```bash
curl -X POST http://localhost:4000/internal/jobs/reconcile \
  -H "content-type: application/json" -d '{}'

curl -X POST http://localhost:4000/internal/jobs/webhooks \
  -H "content-type: application/json" -d '{}'
```

No PowerShell:

```powershell
Invoke-RestMethod -Method Post `
  -Uri 'http://localhost:4000/internal/jobs/reconcile' `
  -ContentType 'application/json' -Body '{}'

Invoke-RestMethod -Method Post `
  -Uri 'http://localhost:4000/internal/jobs/webhooks' `
  -ContentType 'application/json' -Body '{}'
```

## 5. Inspecionar o resultado

```bash
docker compose exec db psql -U pagflux -d pagflux -c \
  "SELECT id, session_id, status, failure_reason, version FROM payments ORDER BY created_at DESC LIMIT 10;"

docker compose exec db psql -U pagflux -d pagflux -c \
  "SELECT order_id, status, last_version FROM merchant_demo.orders ORDER BY updated_at DESC LIMIT 10;"

docker compose exec db psql -U pagflux -d pagflux -c \
  "SELECT event_id, payment_id, event_type, status, attempts, last_error FROM webhook_outbox ORDER BY occurred_at DESC LIMIT 10;"

docker compose exec db psql -U pagflux -d pagflux -c \
  "SELECT event_id, event_type, occurred_at FROM merchant_demo.processed_events ORDER BY occurred_at DESC LIMIT 10;"
```

Para a `session_id` anotada, verifique:

- `payments.status = succeeded`;
- `checkout_sessions.status = completed`;
- o mesmo `event_id` existe uma vez na outbox e uma vez em
  `merchant_demo.processed_events`;
- `webhook_outbox.status = delivered`;
- o pedido do merchant está `paid`.

## 6. Assinatura HMAC

O worker envia `x-pagflux-signature: t=<unix>,v1=<hex>`. O valor `v1` é
`HMAC-SHA256(secret, timestamp + "." + rawBody)`. A demo usa
`whsec_demo_do_not_use_in_prod`, presente somente no Compose/seed local.
O consumidor valida os bytes brutos, rejeita timestamp fora de 300 segundos
e compara o MAC com `timingSafeEqual`.

Execute a prova automatizada, que inclui assinatura válida, body alterado,
timestamp vencido e deduplicação:

```bash
npm test --workspace packages/api -- tests/merchant-webhook.test.ts
```

Não reserialize o JSON para uma conferência manual: espaços e ordem das
chaves alteram os bytes assinados. O `event_id` também vai no header
`x-pagflux-event-id` e no body, permitindo correlacionar outbox e consumidor.

## 7. Encerrar

```bash
npm run compose:down
```

Para também apagar os dados locais do PostgreSQL:

```bash
docker compose down -v
```
