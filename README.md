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

### Política de replay da Idempotency-Key

| Resposta pública | Memorizada? | Comportamento posterior | Justificativa |
|---|---:|---|---|
| `200 succeeded` | Sim | mesmo status e body | desfecho definitivo |
| `200 failed` | Sim | mesmo status, body e motivo | recusa definitiva daquela tentativa |
| `202 processing` | Sim | mesmo `202`, sem chamar o provider | resposta pública original |
| `409 request_in_progress` | Não | recalculado; inclui `Retry-After: 1` | estado transitório |
| `409 session_already_paid` | Sim | mesmo conflito | sessão já concluída |
| `409 payment_already_in_progress` | Sim | mesmo conflito | outra tentativa reservou a sessão |
| `410 session_expired` | Sim | mesmo status e body | sessão não volta a ser pagável |
| `422 idempotency_key_reuse` | Não | recalculado pela divergência de hash | a key não representa dois payloads |
| `500` inesperado | Não | permite takeover depois da janela stale | erro não conclusivo |

O hash usa serialização estável do payload. Respostas memorizadas ficam em
JSONB e todas as respostas do domínio usam serialização canônica, tornando
primeira resposta e replay idênticos byte a byte, inclusive após reinício da
API. O TTL começa na conclusão; o cleaner remove expiradas em lotes e
protege keys `in_flight`. Takeover stale só ocorre com o mesmo
`request_hash`.

### Ciclo da key no checkout

| Situação | Reutiliza a key? | Cria nova key? |
|---|---:|---:|
| erro de rede sem desfecho conhecido | Sim | Não |
| resposta/replay `202` | Sim | Não |
| polling por `payment_id` | não precisa enviar key | Não |
| refresh durante processamento | mantém referência e consulta o servidor | não dispara cobrança |
| recusa final | Não na tentativa seguinte | Sim |
| payload do cartão alterado | Não | Sim |
| sessão expirada | Não | pagamento bloqueado |
| sucesso | Não | estado terminal |

## 4. Como executar

Pré-requisitos:

- Node.js 20.19+ ou 22.12+;
- npm 10+;
- Docker Desktop com engine Linux e Docker Compose v2;
- portas locais livres: `3000`, `4000`, `4001` e `5432`.

O fluxo funciona em Linux, macOS e Windows com containers Linux. Se
`docker` não for reconhecido após a instalação do Docker Desktop,
feche e reabra o terminal e confirme o ambiente com `docker version`.

O Compose já possui valores locais funcionais. Para personalizar, copie
`.env.example` para `.env` (`Copy-Item .env.example .env` no PowerShell).
Isso é opcional para a demo. `PAGFLUX_WEBHOOK_SECRET` é somente um segredo
local, deve coincidir com o seed e nunca deve ser reutilizado em produção.
O `.env.example` documenta valores padrão, unidades e impacto.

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

Na primeira criação do volume, o PostgreSQL executa `01-schema.sql` e
`02-seed.sql`. A API também aplica o schema idempotente ao iniciar. A stack
está pronta quando `docker compose ps` mostra banco e API como `healthy`.

Serviços:

| Componente | URL/porta |
|---|---|
| Loja demo | http://localhost:3000/produto |
| API e checkout | http://localhost:4000 |
| Adquirente simulado | http://localhost:4001 |
| PostgreSQL | `localhost:5432` |

`GET http://localhost:4000/health` confirma que o processo HTTP está vivo.
`GET http://localhost:4000/ready` executa `SELECT 1` e confirma que API e
PostgreSQL estão prontos; esse endpoint é o healthcheck do Compose.

Para parar sem remover os containers:

```bash
docker compose stop
```

Para remover a stack:

```bash
npm run compose:down
```

`docker compose down` preserva o volume do PostgreSQL. `docker compose
down -v` também apaga os dados locais. Para simular um avaliador partindo
do zero:

```bash
docker compose down -v
docker compose build --no-cache
docker compose up -d
```

Isso força o rebuild, recria o banco, aplica schema e executa o seed.

## 5. Testes e evidências

Com a stack ativa, o comando oficial da suíte é:

```bash
npm test
```

Ele agrega as suítes de `packages/api` e `packages/checkout-web`. Os testes
da API usam o PostgreSQL e o adquirente expostos pelo Compose em
`localhost`; `DATABASE_URL` e `PROVIDER_URL` podem apontar para outro
ambiente.

Resultado de referência: **6 arquivos e 45 testes aprovados** na suíte
principal, além do E2E Playwright. A estratégia,
matriz de concorrência e três mutações executadas estão em
[docs/ESTRATEGIA-DE-TESTES.md](docs/ESTRATEGIA-DE-TESTES.md).

Validações e gates:

```bash
npm run build
npm test
npm run test:ui
npm run test:e2e
npm run stress
npm run validate:cards
npm run validate:embed
npm run audit:runtime
```

- `test:ui`: prova os seis estados obrigatórios em React/jsdom;
- `test:e2e`: usa Chromium real, iframe e SDK reais, valida a navegação da
  janela pai, estado final e webhook;
- `validate:cards`: prova os quatro contratos do mock;
- `validate:embed`: prova proxy, SDK, CSP e assets;
- `stress`: executa 50 concorrentes por cenário;
- `audit:runtime`: exige zero vulnerabilidades runtime high/critical.

Para executar uma suíte específica:

```bash
npm test --workspace packages/api -- tests/idempotency.test.ts
npm test --workspace packages/checkout-web -- tests/postMessage.test.ts
```

### Scripts por pacote

| Pacote | Scripts | Uso |
|---|---|---|
| raiz | `build`, `test`, `test:ui`, `test:e2e`, `audit:runtime`, `compose:up`, `compose:down` | comandos oficiais para avaliadores |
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

O fluxo é `merchant → /pagflux-embed → proxy → checkout`. HTML, JavaScript,
CSS, assets e API passam pelo proxy; o navegador percebe merchant e checkout
como same-origin. O proxy remove headers hop-by-hop e `content-length`,
repassa CSP, reescreve o domínio de cookies e mantém redirects manuais.

O modelo atende ao requisito, mas reduz deliberadamente o isolamento:

- o iframe se torna same-origin com a página da loja;
- um merchant malicioso pode inspecionar ou alterar DOM/HTML, injetar
  JavaScript, observar PAN, capturar eventos, alterar respostas, redirects,
  recursos, headers e a própria CSP;
- CSP reduz classes de ataque e `frame-ancestors` controla quem enquadra a
  página, mas não cria uma fronteira de confiança contra a origem que
  controla o proxy;
- `X-Frame-Options` não é emitido porque não expressa allowlist moderna. Sob
  o proxy, `frame-ancestors` protege principalmente contra terceiros, não
  contra o próprio merchant;
- um iframe cross-origin é mais seguro para dados sensíveis;
- em produção, hosted fields e tokenização no domínio do provedor seriam a
  direção adequada para reduzir escopo PCI.

Proteções implementadas: allowlist de origins, CSP `frame-ancestors`,
`postMessage` sem `"*"`, validação de `origin`, `source`, canal, tipo e
`success_url`, além do tratamento explícito dos headers no proxy. Elas não
protegem contra um merchant deliberadamente malicioso que controla a origem.

| Modelo | Isolamento | Customização | Cookies/tracking | Escopo PCI | Complexidade |
|---|---|---|---|---|---|
| Redirect hospedado | alto | baixa | first-party no gateway; jornada interrompida | menor para merchant | baixa no merchant |
| Iframe cross-origin | alto | média/limitada | cookies de terceiros podem ser bloqueados | menor | média |
| Proxy same-origin | baixo | alta | first-party e observável pelo merchant | maior | alta e risco transferido |
| Hosted fields | campos sensíveis isolados | alta ao redor dos campos | depende do provedor | reduzido com tokenização | média/alta |
| SDK/tokenização | token antes do backend merchant | alta | depende da implementação | reduzido, não automaticamente zero | alta |

Gateways escolhem redirect ou iframe direto quando isolamento domina;
hosted fields/SDK quando precisam equilibrar UX e isolamento. O proxy pode
atender uma integração visual específica, mas transfere responsabilidade ao
merchant e não é uma fronteira segura para dados sensíveis.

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

- frontend propositalmente simples e E2E limitado ao fluxo feliz principal;
- autenticação simplificada nos endpoints de demonstração;
- endpoints `/internal/jobs/*` e estatísticas do mock não possuem
  autenticação porque são ferramentas de avaliação;
- workers rodam no processo da API, sem isolamento operacional próprio;
- filas usam PostgreSQL, sem broker ou dead-letter queue externa;
- não há rate limiting, tracing distribuído ou painel de métricas;
- o adquirente é um mock e não cobre todos os formatos de falha reais;
- não há multi-moeda real, parcelamento ou antifraude;
- o proxy same-origin não protege contra merchant deliberadamente malicioso;
- não há hosted fields, tokenização ou domínio de pagamento isolado;
- a solução demonstra invariantes, mas não é uma implementação certificada
  para processar dados de cartão em produção.

Esses cortes mantêm o teste concentrado em consistência. Produção exigiria
identidade/autorização, PCI DSS, gestão e rotação de segredos, tokenização,
antifraude, observabilidade e isolamento operacional.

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
7. políticas comerciais de retenção, particionamento/arquivamento, dashboard
   de outbox e ferramentas de replay;
8. browser matrix, acessibilidade, testes de caos e carga prolongada;
9. telemetria do cleaner, rotação de chaves e segredo por merchant.
