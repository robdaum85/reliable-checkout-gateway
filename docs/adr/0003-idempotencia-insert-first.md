# ADR-0003 — Idempotência insert-first e retomada por consulta

## Contexto

Retries HTTP podem ocorrer por duplo clique, timeout ou perda da resposta.
A chave precisa sobreviver a reinícios e distinguir replay legítimo de
reuso com payload diferente. Há ainda um caso diferente: após refresh, o
checkout perdeu os dados sensíveis do cartão e não deve reconstruir o POST.

O plano inicial era repetir o POST após refresh usando a mesma chave. Essa
ideia foi abandonada: `sessionStorage` pode indicar que houve uma tentativa,
mas não contém — e não deve conter — os dados necessários para repetir uma
cobrança.

## Decisão

Antes do trabalho de pagamento, a API tenta inserir a chave com hash
canônico do payload e estado `in_flight`:

- inserção vencedora executa a operação;
- mesma chave e mesmo hash concluído devolvem a resposta persistida;
- mesma chave ainda em andamento devolve `409 request_in_progress`;
- mesma chave com outro hash devolve `422 idempotency_key_reuse`.

O resultado replayable é gravado no PostgreSQL na transação do desfecho.
Isso inclui o `202 processing` de falha ambígua: repetir a mesma key devolve
o mesmo status e corpo, enquanto o cliente consulta o estado final pelo
identificador do pagamento. Respostas do domínio usam serialização canônica,
portanto o replay HTTP mantém também os mesmos bytes do JSON.

Uma execução `in_flight` abandonada só pode ser retomada se o hash continuar
igual. Chaves vencidas são removidas atomicamente no próximo claim e por um
cleaner periódico com lotes limitados e `SKIP LOCKED`.

Após refresh, o frontend chama
`GET /v1/checkout-sessions/:id/payment` e retoma pelo estado persistido, em
vez de reenviar o cartão.

## Alternativas descartadas

- **Cache em memória:** perde dados ao reiniciar e diverge entre réplicas.
- **Registrar a chave depois do provider:** duas requisições podem vencer
  simultaneamente.
- **Repetir o POST após refresh:** exigiria reter ou reconstruir dados
  sensíveis e confunde “resposta perdida” com “requisição nunca enviada”.
- **Tratar toda repetição como sucesso:** esconderia reuso da chave com
  payload diferente.

## Consequências

Retries com a mesma intenção são seguros e reproduzem status e corpo. O
checkout consegue retomar `processing`, `succeeded` ou `failed` sem nova
cobrança.

Como custo, existe estado adicional com TTL e limpeza operacional em lotes. O
cliente precisa compreender que o `409` de operação em andamento é
transitório. Respostas ambíguas do provider são memorizadas como `202`, e
não como falha, pois o reconciliador ainda precisa determinar a verdade.

## Status

Aceito.
