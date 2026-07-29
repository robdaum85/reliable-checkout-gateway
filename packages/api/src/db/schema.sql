-- =============================================================
-- PagFlux — schema
-- As garantias de corretude do desafio estão ancoradas AQUI, no
-- banco, e não apenas no código de aplicação. Locks protegem o
-- caminho normal; as constraints são a rede de segurança que
-- sobrevive a bug de aplicação, deploy com duas versões no ar e
-- réplica que perdeu o lock.
-- =============================================================

CREATE TABLE IF NOT EXISTS merchants (
  id               TEXT PRIMARY KEY,
  name             TEXT        NOT NULL,
  webhook_url      TEXT        NOT NULL,
  webhook_secret   TEXT        NOT NULL,
  -- origens que podem embarcar o checkout (frame-ancestors + postMessage)
  allowed_origins  TEXT[]      NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -------------------------------------------------------------
-- Sessões de checkout
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS checkout_sessions (
  id            TEXT PRIMARY KEY,
  merchant_id   TEXT        NOT NULL REFERENCES merchants(id),
  amount_cents  BIGINT      NOT NULL CHECK (amount_cents > 0),
  currency      CHAR(3)     NOT NULL,
  order_id      TEXT        NOT NULL,
  success_url   TEXT        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'open'
                            CHECK (status IN ('open', 'completed', 'expired')),
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- criar sessão duas vezes para o mesmo pedido é erro do lojista, não
  -- uma segunda sessão pagável
  UNIQUE (merchant_id, order_id)
);

-- -------------------------------------------------------------
-- Pagamentos
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  id                  TEXT PRIMARY KEY,
  session_id          TEXT        NOT NULL REFERENCES checkout_sessions(id),
  merchant_id         TEXT        NOT NULL REFERENCES merchants(id),
  amount_cents        BIGINT      NOT NULL,
  status              TEXT        NOT NULL
                                  CHECK (status IN ('pending','processing','succeeded','failed')),
  version             INT         NOT NULL DEFAULT 1,
  failure_reason      TEXT,
  card_last4          TEXT,
  -- referência que enviamos ao adquirente; é por ela que o
  -- reconciliador redescobre o destino de um pagamento órfão
  provider_reference  TEXT        NOT NULL,
  provider_charge_id  TEXT,
  processing_since    TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ADR-0001 — lock da sessão e constraints são defesas complementares.
-- GARANTIA 1 — uma sessão nunca gera dois pagamentos bem-sucedidos.
-- Índice único parcial: o banco simplesmente não aceita a segunda linha
-- succeeded, mesmo que o lock de aplicação falhe.
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_success_per_session
  ON payments (session_id)
  WHERE status = 'succeeded';

-- GARANTIA 1b — no máximo uma tentativa em voo por sessão. Impede que
-- duas requisições concorrentes cheguem juntas ao adquirente (cobrar
-- duas vezes e recusar uma depois já seria um incidente financeiro).
-- Linhas 'failed' saem do índice, então o cliente pode tentar de novo.
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_inflight_per_session
  ON payments (session_id)
  WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS payments_stuck_processing
  ON payments (processing_since)
  WHERE status = 'processing';

-- -------------------------------------------------------------
-- Idempotência
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS idempotency_keys (
  merchant_id      TEXT        NOT NULL REFERENCES merchants(id),
  endpoint         TEXT        NOT NULL,
  key              UUID        NOT NULL,
  request_hash     TEXT        NOT NULL,
  state            TEXT        NOT NULL CHECK (state IN ('in_flight', 'completed')),
  response_status  INT,
  response_body    JSONB,
  payment_id       TEXT,
  locked_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ,
  expires_at       TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (merchant_id, endpoint, key)
);

CREATE INDEX IF NOT EXISTS idempotency_keys_expiry ON idempotency_keys (expires_at);

-- -------------------------------------------------------------
-- Outbox transacional de webhooks
-- Gravado na MESMA transação que muda o estado do pagamento. É isso
-- que garante "commit sem webhook" e "webhook sem commit" impossíveis.
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS webhook_outbox (
  event_id         UUID PRIMARY KEY,
  merchant_id      TEXT        NOT NULL REFERENCES merchants(id),
  event_type       TEXT        NOT NULL,
  payload          JSONB       NOT NULL,
  -- carimbo do FATO, não da entrega: é a chave de ordenação no consumidor
  occurred_at      TIMESTAMPTZ NOT NULL,
  status           TEXT        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending','delivering','delivered','dead')),
  attempts         INT         NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error       TEXT,
  delivered_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_outbox_due
  ON webhook_outbox (next_attempt_at)
  WHERE status IN ('pending', 'delivering');

-- =============================================================
-- Lado do LOJISTA (merchant demo). Schema separado só para deixar
-- explícito que é outro sistema — em produção seria outro banco.
-- =============================================================
CREATE SCHEMA IF NOT EXISTS merchant_demo;

-- deduplicação persistida: at-least-once vira efeito exactly-once
CREATE TABLE IF NOT EXISTS merchant_demo.processed_events (
  event_id     UUID PRIMARY KEY,
  event_type   TEXT        NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS merchant_demo.orders (
  order_id           TEXT PRIMARY KEY,
  status             TEXT        NOT NULL DEFAULT 'awaiting_payment',
  -- guarda de ordenação: evento antigo nunca sobrescreve estado novo
  last_version       INT         NOT NULL DEFAULT 0,
  amount_cents       BIGINT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
