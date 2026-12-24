'use strict';

const crypto = require('crypto');
const { withTransaction } = require('../pool');
const { generateApiKey, hashApiKey, safeEqualHex } = require('../../utils/crypto');

/**
 * Repository utilisateurs, comptes et clés API hachées (HMAC-SHA256).
 */
class UsersRepository {
  /**
   * @param {import('pg').Pool} pool
   * @param {string} apiKeyPepper
   */
  constructor(pool, apiKeyPepper) {
    this.pool = pool;
    this.apiKeyPepper = apiKeyPepper;
  }

  /**
   * Provisionne atomiquement un utilisateur, son compte, son solde de crédits initial
   * et sa première clé API. La clé en clair n'est retournée qu'ici.
   *
   * @param {object} params
   * @param {string} params.email
   * @param {string} [params.displayName]
   * @param {string} [params.accountName]
   * @param {string} [params.keyLabel]
   * @param {'live' | 'test'} [params.keyMode='live']
   * @param {string[]} [params.scopes]
   */
  async createUserWithAccountAndApiKey({
    email,
    displayName = null,
    accountName = 'Compte principal',
    keyLabel = 'Clé principale',
    keyMode = 'live',
    scopes = ['company:read', 'billing:write', 'account:read'],
  }) {
    const normalizedEmail = String(email).trim().toLowerCase();
    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const apiKeyId = crypto.randomUUID();
    const { apiKey, keyPrefix } = generateApiKey(keyMode);
    const keyHash = hashApiKey(apiKey, this.apiKeyPepper);

    return withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, email, display_name, status)
         VALUES ($1, $2, $3, 'active')`,
        [userId, normalizedEmail, displayName]
      );

      await client.query(
        `INSERT INTO accounts (id, user_id, name, status)
         VALUES ($1, $2, $3, 'active')`,
        [accountId, userId, accountName]
      );

      await client.query(
        `INSERT INTO credit_balances (account_id, balance)
         VALUES ($1, 0)`,
        [accountId]
      );

      await client.query(
        `INSERT INTO api_keys (id, account_id, key_prefix, key_hash, label, scopes, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'active')`,
        [apiKeyId, accountId, keyPrefix, keyHash, keyLabel, scopes]
      );

      await client.query(
        `INSERT INTO audit_logs (id, actor_type, actor_id, action, resource_type, resource_id, metadata)
         VALUES ($1, 'system', 'provisioning', 'account.created', 'account', $2, $3::jsonb)`,
        [crypto.randomUUID(), accountId, JSON.stringify({ keyPrefix, keyMode })]
      );

      return {
        userId,
        accountId,
        apiKeyId,
        keyPrefix,
        apiKey,
        email: normalizedEmail,
      };
    });
  }

  /**
   * Authentifie une clé API en calculant son HMAC et en comparant en temps constant.
   * Met à jour last_used_at sans bloquer sur erreur secondaire.
   *
   * @param {string} rawApiKey
   * @returns {Promise<object|null>}
   */
  async authenticateApiKey(rawApiKey) {
    if (!rawApiKey || typeof rawApiKey !== 'string') return null;
    if (!this.apiKeyPepper) return null;

    const candidateHash = hashApiKey(rawApiKey, this.apiKeyPepper);
    const res = await this.pool.query(
      `SELECT
         k.id AS api_key_id,
         k.account_id,
         k.key_prefix,
         k.key_hash,
         k.scopes,
         k.status AS key_status,
         k.expires_at,
         a.name AS account_name,
         a.stripe_customer_id,
         a.status AS account_status,
         u.id AS user_id,
         u.email,
         u.status AS user_status
       FROM api_keys k
       INNER JOIN accounts a ON a.id = k.account_id
       INNER JOIN users u ON u.id = a.user_id
       WHERE k.key_hash = $1
       LIMIT 1`,
      [candidateHash]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];

    if (!safeEqualHex(row.key_hash, candidateHash)) return null;
    if (row.key_status !== 'active' || row.account_status !== 'active' || row.user_status !== 'active') {
      return null;
    }
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      return null;
    }

    // Mise à jour asynchrone best-effort de last_used_at
    this.pool
      .query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [row.api_key_id])
      .catch(() => {});

    return {
      apiKeyId: row.api_key_id,
      accountId: row.account_id,
      userId: row.user_id,
      email: row.email,
      accountName: row.account_name,
      stripeCustomerId: row.stripe_customer_id,
      keyPrefix: row.key_prefix,
      scopes: Array.isArray(row.scopes) ? row.scopes : [],
    };
  }

  async getAccountById(accountId) {
    const res = await this.pool.query(
      `SELECT id, user_id, name, stripe_customer_id, status, created_at, updated_at
       FROM accounts
       WHERE id = $1`,
      [accountId]
    );
    return res.rows[0] || null;
  }

  async setStripeCustomerId(accountId, stripeCustomerId) {
    await this.pool.query(
      `UPDATE accounts SET stripe_customer_id = $2, updated_at = NOW()
       WHERE id = $1 AND (stripe_customer_id IS NULL OR stripe_customer_id = $2)`,
      [accountId, stripeCustomerId]
    );
  }
}

module.exports = {
  UsersRepository,
};
