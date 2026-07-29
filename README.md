# PagFlux

## 1. Visão geral

PagFlux é uma implementação de gateway de pagamentos focada nas garantias
que mais importam quando há dinheiro envolvido: idempotência persistida,
proteção contra cobrança dupla, transações curtas, reconciliação de falhas
ambíguas e entrega de webhook via outbox.

O monorepo contém quatro processos em containers:

- API Fastify + checkout React servido como arquivo estático;
- PostgreSQL;
- adquirente simulado;
- loja de demonstração com consumidor de webhook.

O checkout é compilado em um estágio do Dockerfile da API. Não existe um
quinto processo para o frontend.

## 2. Comportamento sob carga

O teste reproduzível `npm run stress` executou dois lotes de 50 pagamentos
simultâneos com o cartão lento `4000 0000 0000 9995`, que leva 10 segundos
no adquirente.

| Cenário | HTTP | Pagamentos | `succeeded` | Chamadas ao provider | Health máximo |
|---|---:|---:|---:|---:|---:|
| mesma sessão e mesma chave | `1×200`, `49×409` | 1 | 1 | 1 | 36,11 ms |
| mesma sessão e chaves diferentes | `1×200`, `49×409` | 1 | 1 | 1 | 2,91 ms |

Os valores foram observados localmente em 29/07/2026 e não representam um
benchmark de capacidade. A evidência procurada é que as invariantes
continuam verdadeiras sob contenção e que I/O lento não ocupa conexões do
pool.

Na suíte, cinco pagamentos de 10 segundos são mantidos simultaneamente no
provider. Depois que todos alcançam a chamada externa, uma consulta simples
ao PostgreSQL continua respondendo em menos de 1 segundo. A mutação que
move essa rede para dentro da transação esgota um pool de cinco conexões e
produz `timeout exceeded when trying to connect`.

## 3. Arquitetura e fluxo principal

```mermaid
flowchart LR
    M[Merchant] -->|cria| S[Checkout Session]
    S --> C[Checkout React]
    C -->|POST /v1/payments| A[API]
    A -->|charge| P[Provider]
    A -->|estado + evento atômicos| O[(PostgreSQL + Outbox)]
    O --> W[Webhook Worker]
    W -->|HMAC + retry| MC[Merchant Consumer]
```

O núcleo usa três transações curtas: claim da chave de idempotência,
reserva do pagamento e desfecho com outbox. A chamada HTTP ao adquirente
fica entre a reserva e o desfecho, sem transação aberta.

As decisões completas estão em:

- [ADR-0001 — lock e constraints](docs/adr/0001-locking-e-constraint-para-duplo-pagamento.md);
- [ADR-0002 — I/O fora da transação](docs/adr/0002-io-do-adquirente-fora-da-transacao.md);
- [ADR-0003 — idempotência insert-first](docs/adr/0003-idempotencia-insert-first.md).

A retenção das Idempotency-Keys usa 24 horas por padrão. O Compose aceita
`IDEMPOTENCY_TTL_HOURS`, `IDEMPOTENCY_STALE_SECONDS`,
`IDEMPOTENCY_CLEANUP_BATCH_SIZE` e `IDEMPOTENCY_CLEANUP_INTERVAL_MS` para
ajustar TTL, retomada de operações órfãs e limpeza em lotes.

## 4. Como executar

Pré-requisitos:

- Node.js 20 ou superior;
- Docker Desktop com engine Linux e Docker Compose.

Se `docker` ainda não for reconhecido após a instalação do Docker Desktop,
feche e reabra o terminal e confirme o ambiente com `docker version`.

Após clonar o repositório:

```bash
npm ci
npm run build
```

Para subir a aplicação:

```bash
npm run compose:up
```

Esse script apenas agrega `docker compose up --build`.

Serviços:

| Componente | URL/porta |
|---|---|
| Loja demo | http://localhost:3000/produto |
| API e checkout | http://localhost:4000 |
| Adquirente simulado | http://localhost:4001 |
| PostgreSQL | `localhost:5432` |

`GET /health` verifica o processo; `GET /ready` executa `SELECT 1` e é
usado pelo healthcheck da API no Compose.

Para parar sem remover os containers:

```bash
docker compose stop
```

Para remover a stack:

```bash
npm run compose:down
```

## 5. Testes e evidências

Com a stack ativa, o comando oficial da suíte é:

```bash
npm test
```

Ele agrega as suítes de `packages/api` e `packages/checkout-web`. Os testes
da API usam o PostgreSQL e o adquirente expostos pelo Compose em
`localhost`; `DATABASE_URL` e `PROVIDER_URL` podem apontar para outro
ambiente.

Resultado de referência: **5 arquivos e 39 testes aprovados**. A estratégia,
matriz de concorrência e três mutações executadas estão em
[docs/ESTRATEGIA-DE-TESTES.md](docs/ESTRATEGIA-DE-TESTES.md).

Validações adicionais:

```bash
npm run stress
npm run validate:cards
npm run validate:embed
```

### Scripts por pacote

| Pacote | Scripts | Uso |
|---|---|---|
| raiz | `build`, `test`, `compose:up`, `compose:down` | comandos oficiais para avaliadores |
| `packages/api` | `build`, `test` | compilação TypeScript e suíte Vitest real |
| `packages/checkout-web` | `build`, `test` | build Vite e testes do canal `postMessage`/SDK |
| `packages/merchant-demo` | `start` | iniciado pelo Docker com `tsx` |
| `packages/mock-acquirer` | `start` | iniciado pelo Docker com `tsx` |

Não há scripts `dev` porque o workflow oficial é o Compose. API e checkout
não possuem `start` locais: a imagem executa `dist/server.js`, e o checkout
é estático dentro da API.

## 6. Cartões e demonstração

| Cartão | Comportamento |
|---|---|
| `4242 4242 4242 4242` | aprovado |
| `4000 0000 0000 0002` | recusado por saldo insuficiente; sessão continua aberta |
| `4000 0000 0000 9995` | aprovado após 10 segundos |
| `4000 0000 0000 0119` | provider aprova e responde erro; API retorna `202` e reconcilia |

`npm run validate:cards` comprovou para os quatro casos: resposta inicial,
estado final do pagamento, estado da sessão, outbox `delivered` e pedido
correspondente no banco do merchant.

O roteiro manual está em [DEMO.md](DEMO.md).

## 7. Decisões de consistência

`SELECT ... FOR UPDATE` serializa reservas da mesma sessão antes de qualquer
efeito externo. Ele foi escolhido no lugar de optimistic locking porque
detectar o conflito depois da chamada ao adquirente seria tarde demais.

Dois índices únicos parciais formam a defesa no banco:

- uma tentativa `pending/processing` por sessão, para impedir múltiplas
  chamadas ao provider;
- um `succeeded` por sessão, como garantia final.

O outbox é inserido na mesma transação que conclui o pagamento. O worker usa
`FOR UPDATE SKIP LOCKED`, retry com backoff e estado `dead` visível após
esgotar tentativas.

Eventos possuem `version` monotônica por pagamento. O consumidor do
merchant deduplica por `event_id` e só aplica versões maiores, portanto
entregas repetidas ou fora de ordem não regridem o pedido.

## 8. Por que React

React foi escolhido porque é a ferramenta de produção já dominada para
modelar os seis estados do checkout e a integração via `postMessage`.
Trocar de stack em um teste de 36 horas — com prazo real próximo de 14
horas e 45% do peso concentrado em concorrência e transações — seria uma
decisão de escopo errada. A interface usa apenas React e Vite; adicionar
framework de fetch ou gerenciamento global de estado não traria garantia
relevante para as poucas chamadas existentes.

## 9. Segurança, operação e limitações conhecidas

### Proxy do checkout

O proxy atende ao requisito de apresentar o checkout sob a origem do
merchant, mas reduz deliberadamente o isolamento:

- o iframe se torna same-origin com a página da loja;
- um merchant malicioso pode acessar ou alterar o DOM do checkout e ler
  campos enquanto são digitados;
- CSP `frame-ancestors` controla quem pode enquadrar a página, mas não
  recupera o isolamento perdido pela topologia;
- um iframe cross-origin é mais seguro para dados sensíveis;
- em produção, hosted fields e tokenização no domínio do provedor seriam a
  direção adequada para reduzir escopo PCI.

Nenhum dado completo de cartão é persistido; apenas os quatro últimos
dígitos ficam no pagamento.

### Métricas operacionais desejadas

- pagamentos iniciados, aprovados, recusados e em `processing`;
- idade e quantidade de pagamentos aguardando reconciliação;
- latência, timeout e taxa de erro por provider;
- conflitos e replays de idempotência;
- outbox pendente, tentativas, entregas e eventos `dead`;
- latência ponta a ponta entre pagamento e atualização do merchant;
- utilização e espera do pool PostgreSQL.

As requisições já são registradas pelo Pino do Fastify. O desfecho de
pagamento acrescenta um evento estruturado com `payment_id`, `session_id`,
`merchant_id`, estado e HTTP status, sem cartão, segredo ou chave de
idempotência.

### Limitações conhecidas

- endpoints `/internal/jobs/*` e estatísticas do mock não possuem
  autenticação porque são ferramentas de avaliação;
- workers rodam no processo da API, sem isolamento operacional próprio;
- não há rate limiting, tracing distribuído ou painel de métricas;
- o adquirente é um mock e não cobre todos os formatos de falha reais;
- a validação automática do embed verifica HTML, SDK, CSP e assets; a
  interação de navegador permanece no roteiro manual;
- a solução demonstra invariantes, mas não é uma implementação certificada
  para processar dados de cartão em produção.

## 10. Com mais tempo

As próximas evoluções seriam guiadas por risco e volume, não por uma lista
de tecnologias:

1. hosted fields/tokenização e revisão PCI antes de aceitar cartões reais;
2. autenticação dos endpoints internos, rate limiting e gestão de segredos;
3. OpenTelemetry, métricas e alertas para pagamentos presos, provider e
   outbox;
4. circuit breaker, políticas configuráveis de timeout e testes de caos do
   adquirente;
5. processo de worker separado quando reconciliação e webhook precisarem de
   escala ou deploy independentes;
6. fila externa somente se throughput ou isolamento operacional superarem a
   simplicidade do outbox PostgreSQL;
7. retenção de idempotência/outbox, ferramentas de replay e runbooks de
   incidentes;
8. testes de navegador e acessibilidade no pipeline.
