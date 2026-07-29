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
npm run validate:embed
npm run validate:cards
npm run stress
```

- `validate:embed`: produto, SDK, iframe proxied, CSP, JavaScript e CSS;
- `validate:cards`: quatro cartões, banco, reconciliação, outbox e merchant;
- `stress`: 50 requisições com chave igual e 50 com chaves diferentes.

## 3. Fluxo feliz no navegador

1. Abra http://localhost:3000/produto.
2. Confirme que o formulário PagFlux aparece dentro da página.
3. Preencha:
   - cartão: `4242 4242 4242 4242`;
   - nome: `Cliente Teste`;
   - validade: `12/30`.
4. Clique em **Pagar R$ 159,90**.
5. Confirme o estado aprovado e o redirecionamento para `/obrigado`.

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
  "SELECT event_type, status, attempts, last_error FROM webhook_outbox ORDER BY occurred_at DESC LIMIT 10;"
```

## 6. Encerrar

```bash
npm run compose:down
```
