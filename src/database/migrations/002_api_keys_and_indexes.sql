-- =============================================================================
-- Migration 002 : Clés API hachées et contraintes complémentaires
-- =============================================================================
-- Aucune clé API en clair n'est jamais stockée en base.
-- Seul key_hash (HMAC-SHA256 avec API_KEY_PEPPER) et un préfixe d'affichage
-- sont persistés.
-- =============================================================================

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  key_prefix VARCHAR(32) NOT NULL,
  key_hash CHAR(64) NOT NULL UNIQUE,
  label VARCHAR(160) NOT NULL DEFAULT 'Clé par défaut',
  scopes TEXT[] NOT NULL DEFAULT ARRAY['company:read', 'billing:write', 'account:read'],
  status VARCHAR(32) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked', 'expired')),
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_keys_account_id ON api_keys(account_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_status ON api_keys(status);
