# PagFlux

O fluxo feliz de um pagamento é relativamente simples.

O desafio real começa nas perguntas ao redor.

Quando comecei a desenhar a arquitetura, percebi que o checkout em si era a
parte mais direta do problema. O que consumiria tempo de verdade eram os
casos em que duas requisições chegam juntas, o provider demora dez segundos
ou uma cobrança é aprovada pouco antes de a conexão cair.

Por isso não tentei reproduzir todas as funcionalidades de um gateway.
Concentrei o projeto em consistência, idempotência, reconciliação e webhooks.
São justamente os pontos que aparecem quando o fluxo deixa de ser feliz.

Se você tem poucos minutos, leia até [Como validar](#como-validar). Os
apêndices funcionam como caderno de engenharia: registram as políticas
completas, as escolhas de segurança e os limites conhecidos.

## O problema que tentei resolver

Criar uma sessão, receber os dados do cartão, chamar o provider e avisar o
merchant não tem muito mistério. As dúvidas começaram aqui:

- e se o comprador clicar duas vezes?
- e se duas instâncias receberem a mesma requisição?
- e se chegarem chaves diferentes para a mesma sessão?
- e se o provider aprovar, mas responder `500`?
- e se o processo morrer entre a cobrança e o commit?
- e se o webhook chegar repetido ou fora de ordem?

Minha preocupação era conseguir provar essas respostas. Não queria depender
apenas da explicação do README. Por isso praticamente todas elas aparecem
também nos testes ou em algum script de validação.

## O que priorizei

Depois dos primeiros rascunhos percebi que precisava de alguns critérios para
não deixar o projeto crescer sem necessidade. Acabei usando quatro decisões
como guia durante toda a implementação:

1. **Uma checkout session não pode produzir duas cobranças aprovadas.**
2. **Uma chamada de rede nunca deve manter uma transação do banco aberta.**
3. **A mesma Idempotency-Key deve reproduzir a mesma resposta pública.**
4. **Um estado final só existe junto com o evento que será entregue ao
   merchant.**

O que ficou fora desse recorte está documentado em
[O que ficou de fora](#apêndice-e--o-que-ficou-de-fora). Procurei manter a
arquitetura proporcional ao problema. Sempre que uma solução mais simples
atendia ao requisito com segurança, preferi esse caminho.

## Arquitetura em cinco minutos

```mermaid
flowchart LR
    M[Merchant] -->|cria| S[Checkout Session]
    S --> C[Checkout React]
    C -->|POST /v1/payments| A[API Fastify]
    A -->|charge / query| P[Mock Acquirer]
    A -->|estado + outbox| D[(PostgreSQL)]
    D --> W[Webhook Worker]
    W -->|HMAC + retry| MC[Merchant Consumer]
```

O monorepo sobe quatro processos:

- API Fastify, que também serve o build estático do checkout React;
- PostgreSQL;
- adquirente simulado;
- merchant de demonstração, incluindo o consumidor de webhook.

O frontend é compilado durante o build da imagem da API. Ele não cria um
quinto serviço.

### O caminho de um pagamento

Essa provavelmente foi a primeira decisão da arquitetura.

Não fazia sentido deixar uma transação aberta enquanto eu esperava uma
chamada HTTP que poderia demorar dez segundos.

Então preferi dividir o fluxo em etapas menores:

```text
TX0  claim da Idempotency-Key

TX1  lock da sessão
     validação de estado e expiração
     reserva do pagamento como processing
     commit

     chamada HTTP ao provider — sem transação aberta

TX2  desfecho do pagamento
     atualização da sessão
     insert na outbox
     persistência da resposta idempotente
     commit
```

`SELECT ... FOR UPDATE` serializa apenas as reservas da mesma sessão. Duas
constraints parciais completam a defesa no banco: uma tentativa
`pending/processing` por sessão e, como garantia final, no máximo um
`succeeded`.

Os detalhes dessas decisões estão registrados em:

- [ADR-0001 — lock e constraints](docs/adr/0001-locking-e-constraint-para-duplo-pagamento.md);
- [ADR-0002 — I/O fora da transação](docs/adr/0002-io-do-adquirente-fora-da-transacao.md);
- [ADR-0003 — idempotência insert-first](docs/adr/0003-idempotencia-insert-first.md).

## Como pensei a consistência

Idempotência não é apenas impedir uma segunda chamada ao provider. O cliente
precisa receber a mesma resposta que recebeu antes, inclusive depois de um
reinício da API.

Por isso, a key é persistida com:

- hash estável do payload;
- estado `in_flight` ou `completed`;
- status HTTP;
- body público;
- pagamento relacionado;
- expiração.

Para evitar pequenas diferenças no replay, a API sempre monta a resposta na
mesma ordem antes de enviá-la. Na validação, comparei a primeira resposta e o
replay byte a byte, inclusive depois de reiniciar a API.

### Uma decisão que mudou durante o projeto

A implementação inicial já possuía uma tabela de idempotência, mas a revisão
do caso `4000 0000 0000 0119` mostrou que impedir duplicidade ainda não era
suficiente. O provider podia aprovar internamente, devolver `500` e deixar a
API com um resultado ambíguo.

Passei então a persistir também o `202 processing`. O replay devolve
exatamente esse mesmo `202`, sem consultar o provider novamente. Um
reconciliador busca a cobrança pela referência e conclui pagamento, sessão e
outbox quando encontra a aprovação.

A mesma revisão trouxe outras duas correções importantes:

- takeover de uma key stale só acontece com o mesmo `request_hash`;
- TTL e cleanup passaram a ter comportamento lógico efetivo, inclusive com
  proteção para keys `in_flight`.

A primeira versão passava em praticamente todos os testes, mas a auditoria
mostrou que ainda havia casos em que o contrato não estava sendo cumprido.
Foi um bom aprendizado: teste verde não significa necessariamente
comportamento correto.

## Como executar

### Pré-requisitos

- Node.js 20.19+ ou 22.12+;
- npm 10+;
- Docker Desktop com containers Linux e Docker Compose v2;
- portas `3000`, `4000`, `4001` e `5432` disponíveis.

O fluxo funciona em Linux, macOS e Windows. No Windows, se `docker` não for
reconhecido logo após a instalação, reabra o terminal e confirme com
`docker version`.

O Compose já possui valores adequados para a demonstração. O `.env` é
opcional:

```bash
cp .env.example .env
```

No PowerShell:

```powershell
Copy-Item .env.example .env
```

O segredo HMAC presente no exemplo é exclusivamente local. Ele deve coincidir
com o seed e nunca deve ser reutilizado em produção.

### Instalação e subida

```bash
npm ci
npm run build
npm run compose:up
```

`compose:up` agrega `docker compose up --build`. Na primeira criação do
volume, o PostgreSQL executa `01-schema.sql` e `02-seed.sql`. A API também
aplica o schema idempotente ao iniciar.

Confira o estado:

```bash
docker compose ps
```

A stack está pronta quando PostgreSQL e API aparecem como `healthy`.

### Serviços

| Componente | Endereço correto | Resultado esperado |
|---|---|---|
| Loja demo | [http://localhost:3000/produto](http://localhost:3000/produto) | página do produto e iframe do checkout |
| API — health | [http://localhost:4000/health](http://localhost:4000/health) | `{"ok":true}` |
| API — readiness | [http://localhost:4000/ready](http://localhost:4000/ready) | processo e PostgreSQL prontos |
| Mock — health | [http://localhost:4001/health](http://localhost:4001/health) | `{"ok":true}` |
| Mock — estatísticas | [http://localhost:4001/internal/stats](http://localhost:4001/internal/stats) | chamadas e cobranças do mock |
| PostgreSQL | `localhost:5432` | conexão TCP; não abrir no navegador |

As raízes `http://localhost:4000/` e `http://localhost:4001/` respondem `404`
por design: não existe rota `GET /`. Isso confirma que o processo respondeu,
mas não é um endpoint funcional.

A porta `5432` fala o protocolo PostgreSQL, não HTTP. Para verificá-la:

```bash
docker compose exec db pg_isready -U pagflux
docker compose exec db psql -U pagflux -d pagflux
```

### Parar, remover e reconstruir

```bash
# pausa sem remover containers
docker compose stop

# remove containers e rede, preservando os dados
npm run compose:down

# remove também o volume PostgreSQL
docker compose down -v
```

Para reproduzir o ambiente de um avaliador partindo do zero:

```bash
docker compose down -v
docker compose build --no-cache
docker compose up -d
```

Esse ciclo força o rebuild das imagens, recria o banco, aplica o schema e
executa o seed.

## Como validar

Antes do primeiro E2E, instale o Chromium gerenciado pelo Playwright:

```bash
npx playwright install chromium
```

Com a stack ativa:

```bash
npm run build
npm test
npm run test:ui
npm run test:e2e
npm run validate:cards
npm run validate:embed
npm run stress
npm run audit:runtime
```

O que cada gate prova:

| Comando | Evidência |
|---|---|
| `npm run build` | checkout Vite e API TypeScript compilam |
| `npm test` | 45 testes de API, concorrência, outbox, frontend e SDK |
| `npm run test:ui` | os seis estados obrigatórios do checkout |
| `npm run test:e2e` | Chromium, iframe, SDK e navegação real da janela pai |
| `npm run validate:cards` | contratos dos quatro cartões até o merchant |
| `npm run validate:embed` | produto, proxy, SDK, CSP, JavaScript e CSS |
| `npm run stress` | 50 concorrentes por cenário e regras de consistência no banco |
| `npm run audit:runtime` | zero vulnerabilidades runtime high/critical |

Para executar uma suíte isolada:

```bash
npm test --workspace packages/api -- tests/idempotency.test.ts
npm test --workspace packages/checkout-web -- tests/postMessage.test.ts
```

O roteiro manual, incluindo inspeção de banco e HMAC, está em
[DEMO.md](DEMO.md). A matriz de testes e as mutações usadas para provar essas
regras estão em
[docs/ESTRATEGIA-DE-TESTES.md](docs/ESTRATEGIA-DE-TESTES.md).

## Casos interessantes

### A aprovação comum — `4242`

`4242 4242 4242 4242` leva entre 200 e 500 ms e termina em `succeeded`. O
E2E comprova o fluxo inteiro:

```text
produto → iframe → processing → succeeded → postMessage
→ SDK → navegação do parent → /obrigado
```

O teste também consulta o banco e exige sessão `completed`, outbox
`delivered`, pedido `paid` e uma única chamada ao provider.

### A recusa — `0002`

`4000 0000 0000 0002` devolve `failed` com
`insufficient_funds`. A sessão permanece aberta porque o comprador pode
tentar outro cartão. O checkout mostra uma mensagem compreensível e descarta
a key anterior antes da nova tentativa.

### O provider lento — `9995`

`4000 0000 0000 9995` demora aproximadamente dez segundos e aprova. Esse
caso existe para tornar visível uma decisão arquitetural: a espera acontece
fora da transação.

O stress executado em 29/07/2026 observou:

| Cenário | HTTP | Pagamentos | `succeeded` | Provider | Health máximo |
|---|---:|---:|---:|---:|---:|
| mesma sessão e mesma key | `1×200`, `49×409` | 1 | 1 | 1 | 11,71 ms |
| mesma sessão e keys diferentes | `1×200`, `49×409` | 1 | 1 | 1 | 6,12 ms |

Isso não é um benchmark de capacidade. O objetivo é mais simples: verificar,
sob contenção, que existe uma cobrança efetiva, nenhuma duplicidade e uma API
responsiva durante o I/O lento.

Na suíte, cinco pagamentos lentos ocupam simultaneamente o provider enquanto
uma consulta ao PostgreSQL continua respondendo em menos de um segundo. Uma
mutação que move a rede para dentro da transação esgota um pool de cinco
conexões e produz `timeout exceeded when trying to connect`.

### A aprovação ambígua — `0119`

`4000 0000 0000 0119` é o caso mais importante da demonstração:

1. o mock aprova e armazena a cobrança;
2. a resposta HTTP volta como `500`;
3. a API responde `202 processing`;
4. o replay da key devolve o mesmo `202`, sem novo charge;
5. o reconciliador consulta a referência no mock;
6. pagamento, sessão e outbox são concluídos atomicamente;
7. o merchant recebe o webhook.

Marcar esse pagamento como `failed` apenas pelo timeout seria o pior desfecho:
o cartão poderia ter sido debitado enquanto o pedido seria recusado.

## O que aprendi durante o projeto

Algumas conclusões ficaram mais claras durante as revisões:

- **Idempotência é um contrato de resposta, não só uma trava.** Persistir o
  efeito sem persistir status e body ainda permite um replay incorreto.
- **O banco deve proteger a regra sozinho.** Lock de aplicação é útil,
  mas índices parciais continuam valendo se um caminho novo esquecer a regra.
- **Ambiguidade precisa aparecer no estado.** `processing` e reconciliação são
  mais honestos do que adivinhar sucesso ou falha.
- **Exactly-once na rede é uma promessa ruim.** O modelo real é entrega
  at-least-once com consumidor idempotente.
- **Segurança depende da topologia.** CSP não devolve o isolamento perdido
  quando merchant e checkout se tornam same-origin.
- **Documentação reproduzível faz parte da solução.** Um comando no README só
  é útil se funcionar depois de `down -v` e build sem cache.

## O que decidi não fazer

Durante o desenvolvimento cheguei a considerar Redis para coordenar a
idempotência e BullMQ para executar os workers.

Desisti das duas ideias.

Para o volume e para o objetivo do projeto, o PostgreSQL já resolvia os locks,
a retenção das keys e a outbox. Redis e BullMQ acrescentariam mais dois
componentes para instalar, observar e explicar, sem melhorar as garantias que
eu precisava provar.

Também considerei separar API, reconciliador e webhook worker em serviços
independentes. Preferi mantê-los no mesmo processo por enquanto. As fronteiras
de código já existem, e separar o deploy só faria sentido quando carga ou
operação independente justificassem isso.

No frontend segui o mesmo critério. Não havia requisito de framework nem de
uma interface sofisticada. Usei React porque era a ferramenta com que eu
conseguiria modelar os seis estados rapidamente e reservar mais tempo para
concorrência, consistência e webhooks.

No fim, achei mais interessante entregar poucos componentes com regras bem
provadas do que aumentar a arquitetura para ela parecer mais completa.

## O que faria diferente em produção

Eu manteria as garantias principais, mas mudaria várias fronteiras
operacionais:

1. hosted fields ou tokenização antes de aceitar cartões reais;
2. autenticação e autorização dos endpoints internos;
3. segredo individual por merchant, rotação e gestão em cofre;
4. OpenTelemetry, métricas e alertas para reconciliação e outbox;
5. circuit breaker e políticas claras de timeout;
6. workers separados quando precisarem de escala ou deploy independente;
7. dashboard de outbox, replay controlado e estratégia de dead-letter;
8. políticas comerciais de retenção e arquivamento;
9. browser matrix, acessibilidade, caos e carga prolongada.

Uma fila externa só entraria quando throughput ou isolamento operacional
justificassem o custo. Para o volume desta demonstração, a outbox no
PostgreSQL mantém a garantia durável com menos componentes.

---

# Apêndice A — Por dentro do fluxo de pagamento

## Transações e constraints

O núcleo usa três transações curtas:

- **TX0:** tenta inserir a Idempotency-Key. Um conflito revela replay,
  payload divergente ou requisição em andamento.
- **TX1:** bloqueia a checkout session, valida expiração/estado e reserva o
  pagamento como `processing`.
- **TX2:** persiste o desfecho, atualiza a sessão, insere a outbox e conclui a
  resposta idempotente.

A chamada `charge` fica entre TX1 e TX2. Nenhum lock permanece durante a
rede.

`SELECT ... FOR UPDATE` foi escolhido em vez de optimistic locking porque
descobrir o conflito depois de chamar o adquirente seria tarde demais.
Advisory lock ou Redis lock adicionariam coordenação sem substituir as
constraints finais do PostgreSQL.

## Falhas parciais

Se TX2 falhar durante o insert da outbox, a transação inteira sofre rollback:
o pagamento reservado em TX1 permanece `processing`, a sessão não vira
`completed` e nenhum evento parcial existe. O reconciliador pode retomar esse
pagamento consultando a verdade no provider.

Se o commit de TX2 funcionar, o evento já está durável. O worker pode estar
fora do ar, reiniciar ou enfrentar falha de rede; o registro permanece
`pending` até nova tentativa.

# Apêndice B — Os detalhes da idempotência

## Respostas memorizadas

| Resposta pública | Memorizada? | Comportamento posterior | Motivo |
|---|---:|---|---|
| `200 succeeded` | Sim | mesmo status e body | desfecho definitivo |
| `200 failed` | Sim | mesmo status, body e motivo | recusa definitiva da tentativa |
| `202 processing` | Sim | mesmo `202`, sem provider | resposta pública original |
| `409 request_in_progress` | Não | recalculado com `Retry-After: 1` | estado transitório |
| `409 session_already_paid` | Sim | mesmo conflito | sessão concluída |
| `409 payment_already_in_progress` | Sim | mesmo conflito | sessão já reservada |
| `410 session_expired` | Sim | mesmo status e body | estado terminal |
| `422 idempotency_key_reuse` | Não | recalculado pela divergência de hash | key não representa dois payloads |
| `500` inesperado | Não | aceita takeover após a janela stale | erro não conclusivo |

O TTL começa quando a operação termina. O padrão é 24 horas, configurável
por `IDEMPOTENCY_TTL_HOURS`. O cleaner:

- remove registros expirados em lotes;
- usa `SKIP LOCKED`;
- não remove uma key `in_flight` ativa;
- permite takeover stale apenas depois de
  `IDEMPOTENCY_STALE_SECONDS`;
- preserva o hash original e rejeita payload divergente.

## Ciclo da key no frontend

| Situação | Reutiliza a key? | Cria nova key? |
|---|---:|---:|
| erro de rede sem desfecho | Sim | Não |
| resposta ou replay `202` | Sim | Não |
| polling por `payment_id` | key não é enviada | Não |
| refresh durante processamento | consulta a tentativa existente | não dispara cobrança |
| recusa final | Não na próxima tentativa | Sim |
| payload alterado | Não | Sim |
| sessão expirada | Não | pagamento bloqueado |
| sucesso | Não | estado terminal |

A referência fica em `sessionStorage`, indexada pela sessão e por um
fingerprint sem PAN completo. Depois de um refresh, o checkout consulta o
pagamento mais recente em vez de guardar dados do cartão ou reenviar o POST.

# Apêndice C — Algumas observações sobre o proxy

## O modelo implementado

```text
merchant
  └── /pagflux-embed/*
        └── proxy
              └── checkout/API
```

HTML, JavaScript, CSS, assets e chamadas da API passam pelo proxy. Para o
navegador, merchant e checkout pertencem à mesma origem.

O proxy remove headers hop-by-hop e `content-length`, repassa CSP, reescreve
o domínio de cookies e mantém redirects manuais. O checkout usa assets
relativos para funcionar tanto diretamente quanto sob o prefixo do proxy.

## O custo do same-origin

O proxy foi uma decisão consciente de escopo. Ele simplifica a demonstração,
mas não cria uma fronteira de segurança contra o merchant. Uma loja maliciosa
pode, em princípio:

- inspecionar ou alterar DOM e HTML;
- injetar JavaScript;
- observar PAN e outros campos;
- capturar eventos;
- alterar respostas, redirects, recursos, headers ou a própria CSP.

CSP reduz algumas classes de ataque, mas não recupera o isolamento contra a
origem que controla o proxy. `frame-ancestors` protege principalmente contra
terceiros enquadrando o checkout. `X-Frame-Options` não é emitido porque não
expressa uma allowlist moderna.

Proteções efetivamente implementadas:

- allowlist de origins;
- CSP `frame-ancestors`;
- `postMessage` sem target `"*"`;
- validação de `event.origin` e `event.source`;
- validação de canal e tipo;
- validação da `success_url` contra a origem do merchant;
- tratamento dos headers que atravessam o proxy.

## Alternativas

| Modelo | Isolamento | Customização | Cookies/tracking | Escopo PCI | Complexidade |
|---|---|---|---|---|---|
| Redirect hospedado | alto | baixa | first-party no gateway; interrompe a jornada | menor para merchant | baixa no merchant |
| Iframe cross-origin | alto | média/limitada | cookies de terceiros podem ser bloqueados | menor | média |
| Proxy same-origin | baixo | alta | first-party e observável pelo merchant | maior | alta e risco transferido |
| Hosted fields | campos sensíveis isolados | alta ao redor dos campos | depende do provider | reduzido com tokenização | média/alta |
| SDK/tokenização | token antes do backend merchant | alta | depende da implementação | reduzido, não automaticamente zero | alta |

Em produção, eu tenderia a iframe cross-origin, hosted fields ou tokenização,
dependendo do equilíbrio entre isolamento, experiência e personalização.

# Apêndice D — Como tratei os webhooks

O evento é criado na mesma transação do estado final. O worker usa
`FOR UPDATE SKIP LOCKED`, retry com backoff exponencial e jitter, e move o
evento para `dead` depois de esgotar as tentativas.

O contrato é:

```text
entrega at-least-once
+
consumidor idempotente
```

Cada evento possui `event_id` e `version`. O merchant:

- verifica HMAC-SHA256 sobre `timestamp.rawBody`;
- rejeita timestamps fora da tolerância;
- compara o MAC com `timingSafeEqual`;
- deduplica por `event_id`;
- só aplica versões maiores, impedindo regressão quando eventos chegam fora
  de ordem.

Os logs estruturados incluem IDs de pagamento, sessão e merchant, status e
HTTP, mas não registram cartão, segredo ou Idempotency-Key.

# Apêndice E — O que ficou de fora

- frontend propositalmente simples;
- E2E limitado ao fluxo feliz principal;
- autenticação simplificada na demonstração;
- endpoints internos e estatísticas do mock sem autenticação;
- provider simulado;
- workers no processo da API;
- fila baseada no PostgreSQL, sem broker ou dead-letter queue externa;
- observabilidade e métricas ainda limitadas;
- ausência de multi-moeda real, parcelamento e antifraude;
- ausência de PCI DSS, hosted fields e tokenização reais;
- proxy same-origin inadequado como fronteira contra merchant malicioso;
- sem rate limiting, tracing distribuído ou painel operacional.

Esses cortes mantêm a entrega concentrada em consistência e falhas parciais.
Nenhum dado completo de cartão é persistido; somente os quatro últimos
dígitos ficam associados ao pagamento. Ainda assim, isso não torna a solução
certificada ou adequada para processar cartões reais.

Métricas que eu acompanharia em produção:

- pagamentos iniciados, aprovados, recusados e presos em `processing`;
- idade e volume de reconciliações;
- latência, timeout e erro por provider;
- conflitos e replays idempotentes;
- outbox pendente, retries, entregas e eventos `dead`;
- latência até atualização do merchant;
- utilização e espera do pool PostgreSQL.

# Apêndice F — Comandos para reproduzir o projeto

| Local | Scripts | Uso |
|---|---|---|
| raiz | `build`, `test`, `test:ui`, `test:e2e`, `audit:runtime` | gates oficiais |
| raiz | `compose:up`, `compose:down` | ciclo da stack |
| raiz | `stress`, `validate:cards`, `validate:embed` | provas HTTP e de concorrência |
| `packages/api` | `build`, `test` | TypeScript e Vitest |
| `packages/checkout-web` | `build`, `test`, `test:ui` | Vite, canal/SDK e estados React |
| `packages/merchant-demo` | `start` | iniciado pelo Compose |
| `packages/mock-acquirer` | `start` | iniciado pelo Compose |

Não há scripts `dev` porque o workflow oficial é o Compose. A imagem executa
`dist/server.js`; o checkout é estático dentro da API.

Cartões disponíveis:

| Cartão | Comportamento |
|---|---|
| `4242 4242 4242 4242` | aprovação em 200–500 ms |
| `4000 0000 0000 0002` | recusa por `insufficient_funds` |
| `4000 0000 0000 9995` | aprovação após aproximadamente 10 segundos |
| `4000 0000 0000 0119` | aprovação interna, `500`, `202` e reconciliação |
