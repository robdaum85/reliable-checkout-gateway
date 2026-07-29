# ADR-0002 — I/O do adquirente fora da transação

## Contexto

O adquirente pode responder em centenas de milissegundos ou levar 10
segundos. Manter uma transação e uma conexão do pool abertas durante essa
espera transforma lentidão de terceiro em indisponibilidade da API.

## Decisão

O pagamento é dividido em transações curtas, com a rede entre elas:

1. **TX0:** reivindica a chave de idempotência;
2. **TX1:** bloqueia a sessão e cria o pagamento `processing`;
3. **I/O:** chama o adquirente sem conexão do pool reservada;
4. **TX2:** conclui pagamento e sessão, grava outbox e resposta idempotente.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant A as API
    participant D as PostgreSQL
    participant P as Provider
    participant W as Worker

    C->>A: POST /v1/payments
    A->>D: TX0 — claim da Idempotency-Key
    D-->>A: commit
    A->>D: TX1 — lock da sessão + payment processing
    D-->>A: commit
    A->>P: charge (sem transação aberta)
    P-->>A: approved / declined / erro ambíguo
    A->>D: TX2 — status + sessão + outbox + idempotência
    D-->>A: commit atômico
    W->>D: claim do outbox
    W->>C: webhook assinado
```

Se o provider falhar de forma ambígua ou o processo morrer entre TX1 e
TX2, o pagamento permanece `processing`; o reconciliador consulta o
provider por uma referência determinística.

No erro ambíguo, a API persiste e reproduz o `202 processing` original na
Idempotency-Key. A reconciliação altera pagamento, sessão e outbox em uma
nova transação atômica; o cliente acompanha o resultado por consulta.

## Alternativas descartadas

- **Uma única transação envolvendo o provider:** seria mais linear, mas
  esgotaria o pool sob latência externa.
- **Marcar como falha em qualquer timeout:** pode negar um pedido cujo
  cartão foi efetivamente debitado.
- **Processar tudo de forma assíncrona:** mudaria o contrato do checkout e
  aumentaria o escopo sem eliminar a necessidade de reconciliação.

## Consequências

Leituras e novas sessões continuam respondendo enquanto pagamentos lentos
aguardam o provider. Em teste local, cinco chamadas de 10 segundos não
bloquearam o banco; ao mover o I/O para dentro da TX com pool de cinco
conexões, `SELECT 1` falhou por timeout.

O custo é uma janela persistente em `processing`, além de worker,
monitoramento e política de abandono para cobranças que nunca chegaram ao
provider. A implementação fica mais complexa que uma transação monolítica.

## Status

Aceito.
