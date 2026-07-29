# PagFlux

## 1. Visão geral

PagFlux é uma implementação de gateway de pagamentos com foco em correção transacional, idempotência e webhook delivery.

## 2. Comportamento sob carga

Em execução local, 5 pagamentos simultâneos com cartão `4000 0000 0000 9995` foram submetidos para validar que a API continua respondendo a uma consulta simples durante a espera do adquirente.

## 3. Como executar

```bash
npm install
docker compose up --build
```

## 4. Cartões de teste

- `4242 4242 4242 4242`: aprovado
- `4000 0000 0000 0002`: recusado
- `4000 0000 0000 9995`: lento
- `4000 0000 0000 0119`: aprova no adquirente, requer reconciliação

## 5. Observações

- O fluxo de checkout usa a sessão de pagamento e o SDK de embed.
- O worker de reconciliação e o dispatcher de webhook são executados pelo processo da API.
- A validação de entrada usa Zod para os dois endpoints de escrita.
