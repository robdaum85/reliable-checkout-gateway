# ADR-0001 — Lock e constraints contra duplo pagamento

## Contexto

Duas abas, retries ou compradores impacientes podem enviar pagamentos para
a mesma sessão com chaves de idempotência diferentes. Idempotência não
resolve esse caso. Também não basta impedir dois estados finais de sucesso:
enviar duas cobranças ao adquirente e estornar uma depois já seria um
incidente financeiro.

## Decisão

A reserva executa `SELECT ... FOR UPDATE` na linha de
`checkout_sessions`. Dentro da mesma transação, cria o pagamento como
`processing`. O banco aplica ainda duas constraints complementares:

- `payments_one_inflight_per_session`: no máximo uma tentativa
  `pending/processing` por sessão;
- `payments_one_success_per_session`: no máximo um sucesso final.

O lock coordena o fluxo esperado; os índices continuam protegendo a
invariante se um caminho futuro esquecer a coordenação.

## Alternativas descartadas

- **Optimistic locking:** detectaria a disputa tarde demais se a chamada
  externa já tivesse ocorrido.
- **Advisory lock:** não possui vínculo declarativo com a linha e é mais
  fácil de esquecer em um novo caminho de código.
- **Lock distribuído em Redis:** adicionaria outro sistema e ainda exigiria
  uma constraint no PostgreSQL para a garantia final.
- **Somente índice de sucesso:** protege o estado final, mas não impede duas
  chamadas ao adquirente.

## Consequências

A garantia fica próxima dos dados e funciona com várias réplicas da API.
Após uma recusa, a linha sai do índice de “in-flight” e a sessão pode ser
tentada novamente.

Como custo, requisições para a mesma sessão são serializadas, o desenho
depende de SQL específico do PostgreSQL e violações de constraint precisam
ser traduzidas para respostas de domínio. Os testes de mutação mostraram
que retirar o lock permite uma segunda reserva precoce e retirar o índice
de “in-flight” permite múltiplas chamadas ao provider.

## Status

Aceito.
