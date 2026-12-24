-- =============================================================================
-- Migration 001 : Schéma initial PostgreSQL pour api-entreprises-fr
-- =============================================================================
-- Tables :
--   - users
--   - accounts
--   - credit_balances
--   - credit_ledger (source de vérité immuable des mouvements de crédits)
--   - payment_transactions (historique unifié Stripe + x402)
--   - stripe_events (idempotence stricte des webhooks Stripe)
--   - x402_transactions (anti-replay & traçabilité des règlements x402)
--   - api_usage (journalisation des appels API)
--   - audit_logs (journal d'audit de sécurité et financier)
-- =============================================================================

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email VARCHAR(320) NOT NULL UNIQUE,
  display_name VARCHAR(160),
  status VARCHAR(32) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name VARCHAR(160) NOT NULL,
  stripe_customer_id VARCHAR(255) UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_accounts_user_id ON accounts(user_id);

-- Solde matérialisé synchronisé dans la même transaction SQL que credit_ledger.
-- Le ledger reste la source de vérité pour tout audit ou reconstruction.
CREATE TABLE IF NOT EXISTS credit_balances (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_transactions (
  id UUID PRIMARY KEY,
  account_id UUID REFERENCES accounts(id) ON DELETE RESTRICT,
  provider VARCHAR(32) NOT NULL CHECK (provider IN ('stripe', 'x402')),
  external_id VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL CHECK (type IN ('purchase', 'refund', 'dispute', 'per_request')),
  status VARCHAR(32) NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'refunded', 'disputed')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency VARCHAR(16) NOT NULL,
  credits_delta BIGINT NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_payment_provider_external UNIQUE (provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_account_created
  ON payment_transactions(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_status
  ON payment_transactions(status);

-- Ledger append-only : chaque modification de solde DOIT correspondre à une écriture ici.
CREATE TABLE IF NOT EXISTS credit_ledger (
  id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  delta BIGINT NOT NULL CHECK (delta <> 0),
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  entry_type VARCHAR(32) NOT NULL CHECK (
    entry_type IN ('grant', 'purchase', 'usage', 'refund', 'dispute_hold', 'adjustment')
  ),
  reference_type VARCHAR(64) NOT NULL,
  reference_id VARCHAR(255) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL UNIQUE,
  description VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_account_created
  ON credit_ledger(account_id, created_at DESC);

-- Table d'idempotence des événements Stripe reçus via webhook.
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id VARCHAR(255) PRIMARY KEY,
  event_type VARCHAR(128) NOT NULL,
  api_version VARCHAR(64),
  processing_status VARCHAR(32) NOT NULL DEFAULT 'received'
    CHECK (processing_status IN ('received', 'processed', 'ignored', 'failed')),
  payload_sha256 CHAR(64) NOT NULL,
  error_message VARCHAR(500),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_stripe_events_type_status
  ON stripe_events(event_type, processing_status);

-- Table anti-replay et traçabilité complète des paiements x402 (EIP-3009 sur Base).
CREATE TABLE IF NOT EXISTS x402_transactions (
  id UUID PRIMARY KEY,
  network VARCHAR(64) NOT NULL,
  payer_address VARCHAR(128) NOT NULL,
  pay_to_address VARCHAR(128) NOT NULL,
  asset_address VARCHAR(128) NOT NULL,
  amount_atomic NUMERIC(38, 0) NOT NULL CHECK (amount_atomic > 0),
  nonce VARCHAR(128) NOT NULL,
  tx_hash VARCHAR(128),
  status VARCHAR(32) NOT NULL CHECK (status IN ('pending', 'settled', 'failed')),
  endpoint VARCHAR(255) NOT NULL,
  request_id VARCHAR(128),
  error_reason VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ,
  CONSTRAINT uq_x402_network_payer_nonce UNIQUE (network, payer_address, nonce)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_x402_transactions_tx_hash
  ON x402_transactions(tx_hash)
  WHERE tx_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_x402_transactions_created
  ON x402_transactions(created_at DESC);

CREATE TABLE IF NOT EXISTS api_usage (
  id UUID PRIMARY KEY,
  account_id UUID REFERENCES accounts(id) ON DELETE SET NULL,
  api_key_id UUID,
  request_id VARCHAR(128) NOT NULL,
  method VARCHAR(16) NOT NULL,
  endpoint VARCHAR(255) NOT NULL,
  payment_method VARCHAR(32) NOT NULL CHECK (payment_method IN ('free', 'credits', 'x402', 'none')),
  status_code INTEGER NOT NULL,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  query_type VARCHAR(32),
  client_ip_hash CHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_usage_account_created
  ON api_usage(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_usage_created
  ON api_usage(created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY,
  actor_type VARCHAR(32) NOT NULL CHECK (actor_type IN ('system', 'user', 'api_key', 'stripe', 'x402', 'admin')),
  actor_id VARCHAR(255),
  action VARCHAR(128) NOT NULL,
  resource_type VARCHAR(64),
  resource_id VARCHAR(255),
  request_id VARCHAR(128),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
