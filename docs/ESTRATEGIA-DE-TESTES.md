# Estratégia de testes

## Objetivo

A suíte prioriza as propriedades que não podem ser garantidas por testes
unitários isolados: concorrência real, locks, constraints, idempotência
persistida e atomicidade do outbox. Por isso, os testes usam PostgreSQL real
e o mesmo adquirente HTTP simulado utilizado pela aplicação.

Não há retry automático na suíte. Uma corrida intermitente é tratada como
falha do sistema, não como motivo para repetir até passar.

## Camadas

| Camada | Evidência |
|---|---|
| Validação de entrada | Zod nos dois endpoints de escrita |
| Idempotência | replay, conflito de payload, concorrência com a mesma chave e persistência |
| Retenção idempotente | TTL lógico, takeover stale por hash e cleanup limitado por lote |
| Concorrência | barreiras, portões e 20 repetições do cenário de dez requisições |
| Banco | locks e índices parciais exercitados em PostgreSQL real |
| Falha parcial | aprovação seguida de erro do provider e reconciliação posterior |
| Webhook | rollback da outbox, deduplicação e eventos fora de ordem por `version` |
| Embed | `origin`, `source`, channel, tipo e `targetOrigin` do `postMessage` |
| Carga | provider lento, pool de conexões e health durante I/O |

## Execução normal

Com os containers ativos:

```bash
npm test
```

O agregador raiz chama as suítes de `packages/api` e
`packages/checkout-web`. Os testes da API usam o PostgreSQL e o adquirente
expostos pelo Compose em `localhost`; as variáveis `DATABASE_URL` e
`PROVIDER_URL` permitem apontar para outro ambiente.

Resultado de referência em 29/07/2026: **5 arquivos e 39 testes aprovados**.

O estresse reproduzível usa 50 requisições por cenário:

```bash
npm run stress
```

Ele falha se houver mais de um pagamento, mais de um `succeeded`, mais de
uma chamada ao provider ou health acima de 1 segundo. A concorrência pode
ser ajustada entre 2 e 100 por `CONCURRENCY`.

## Matriz de concorrência

| Sessão | Idempotency-Key | Resultado esperado |
|---|---|---|
| mesma | mesma | uma execução; concorrentes recebem `409 request_in_progress` |
| mesma | diferentes | uma cobrança; demais recebem `409` |
| diferentes | diferentes | execuções independentes |
| mesma, após recusa | nova | nova tentativa permitida |
| mesma, após sucesso | nova | `409 session_already_paid` |

## Testes de mutação executados

As mutações abaixo foram aplicadas manualmente, uma por vez, e restauradas
antes da execução seguinte. “Morta” significa que a suíte ficou vermelha
pelo motivo arquitetural esperado.

| Mutação | Teste detector | Falha observada | Resultado |
|---|---|---|---|
| Remover `FOR UPDATE` da leitura da sessão | `o lock da sessão bloqueia uma segunda reserva antes do INSERT` | a segunda requisição terminou enquanto a primeira ainda estava dentro da TX1 | **Morta** |
| Remover `payments_one_inflight_per_session` | `10 requisições concorrentes, keys diferentes` | múltiplas cobranças chegaram ao desfecho; o índice final de sucesso rejeitou duplicata tarde demais | **Morta** |
| Mover o I/O do provider para dentro da TX1 | `5 pagamentos de 10s em paralelo não impedem a API de responder`, com `PG_POOL_MAX=5` | `timeout exceeded when trying to connect` após esgotar as cinco conexões | **Morta** |

O segundo experimento remove especificamente o índice de pagamentos em voo.
O índice `payments_one_success_per_session` continuou ativo e impediu dois
estados finais de sucesso, mas não evitou que mais de uma chamada chegasse
ao provider. Essa diferença é o motivo de manter as duas constraints.

Após restaurar as três mutações, a suíte correspondente voltou a ficar
integralmente verde.

## Critérios que o estresse comprovou

Em dois lotes de 50 requisições com provider de 10 segundos:

- mesma chave: `1×200`, `49×409`, uma chamada ao provider;
- chaves diferentes: `1×200`, `49×409`, uma chamada ao provider;
- uma linha e um único `succeeded` no banco em cada cenário;
- pior health observado: **36,11 ms** em 40 amostras combinadas.

Esses números são observações da máquina local, não um benchmark de
capacidade. O objetivo é validar invariantes sob contenção.

## Limitações da estratégia

- O contrato de `postMessage` é testado com janelas simuladas; a renderização
  visual do iframe continua validada na demonstração manual.
- O mock não simula todos os timeouts e formatos de erro de um adquirente
  real.
- O teste de estresse local comprova corretude, não define capacidade para
  produção.
- Segurança do proxy e isolamento de origem exigem análise arquitetural além
  de testes funcionais.
