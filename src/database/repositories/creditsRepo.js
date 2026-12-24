'use strict';

const crypto = require('crypto');
const { withTransaction } = require('../pool');

/**
 * Repository transactionnel des crédits et du ledger immuable.
 * Règle absolue : `credit_balances.balance` n'est JAMAIS modifié sans écrire
 * simultanément une entrée correspondante dans `credit_ledger` (dans la même tx).
 */
class CreditsRepository {
  /**
   * @param {import('pg').Pool} pool
   */
  constructor(pool) {
    this.pool = pool;
  }

  async getBalance(accountId) {
    const res = await this.pool.query(
      `SELECT balance, updated_at FROM credit_balances WHERE account_id = $1`,
      [accountId]
    );
    if (res.rows.length === 0) {
      return { balance: 0, updatedAt: null };
    }
    return {
      balance: Number(res.rows[0].balance),
      updatedAt: res.rows[0].updated_at,
    };
  }

  /**
   * Calcule le solde réel directement depuis le ledger (pour audit/réconciliation).
   * @param {string} accountId
   * @returns {Promise<number>}
   */
  async computeLedgerBalance(accountId) {
    const res = await this.pool.query(
      `SELECT COALESCE(SUM(delta), 0) AS ledger_sum
       FROM credit_ledger
       WHERE account_id = $1`,
      [accountId]
    );
    return Number(res.rows[0].ledger_sum);
  }

  /**
   * Applique une écriture atomique idempotente dans le ledger (exécutable dans
   * une transaction existante ou autonome).
   *
   * @param {object} params
   * @param {import('pg').PoolClient} [params.client]
   * @param {string} params.accountId
   * @param {number} params.delta - Positif pour crédit, négatif pour débit
   * @param {'grant'|'purchase'|'usage'|'refund'|'dispute_hold'|'adjustment'} params.entryType
   * @param {string} params.referenceType
   * @param {string} params.referenceId
   * @param {string} params.idempotencyKey
   * @param {string} [params.description]
   * @param {boolean} [params.allowPartialDebit=false] - Utilisé pour remboursements si crédits déjà partiellement consommés
   * @returns {Promise<{ applied: boolean, duplicate: boolean, insufficient: boolean, balance: number, actualDelta: number, entryId: string|null }>}
   */
  async applyEntry(params) {
    const execute = async (client) => {
      const {
        accountId,
        delta,
        entryType,
        referenceType,
        referenceId,
        idempotencyKey,
        description = null,
        allowPartialDebit = false,
      } = params;

      if (!Number.isSafeInteger(delta) || delta === 0) {
        throw new Error('delta doit être un entier non nul.');
      }

      // 2. Verrouillage de la ligne de solde (FOR UPDATE empêche toute race condition)
      await client.query(
        `INSERT INTO credit_balances (account_id, balance)
         VALUES ($1, 0)
         ON CONFLICT (account_id) DO NOTHING`,
        [accountId]
      );

      const balRes = await client.query(
        `SELECT balance FROM credit_balances WHERE account_id = $1 FOR UPDATE`,
        [accountId]
      );
      const currentBalance = Number(balRes.rows[0].balance);

      if (!Number.isSafeInteger(currentBalance)) {
        throw new Error('Solde de crédits hors limites numériques sûres.');
      }

      // 1. Vérification d'idempotence préalable
      const existing = await client.query(
        `SELECT id, account_id, delta, balance_after, entry_type, reference_type, reference_id FROM credit_ledger WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (existing.rows.length > 0) {
        const prior = existing.rows[0];
        if (prior.account_id !== accountId || prior.entry_type !== entryType ||
            prior.reference_type !== referenceType || prior.reference_id !== referenceId ||
            (!allowPartialDebit && Number(prior.delta) !== delta)) {
          throw new Error('Conflit de clé idempotente dans le ledger.');
        }
        return {
          applied: false,
          duplicate: true,
          insufficient: false,
          balance: Number(existing.rows[0].balance_after),
          actualDelta: Number(existing.rows[0].delta),
          entryId: existing.rows[0].id,
        };
      }

      let actualDelta = delta;
      if (delta < 0 && currentBalance + delta < 0) {
        if (allowPartialDebit) {
          actualDelta = -currentBalance;
          if (actualDelta === 0) {
            return {
              applied: false,
              duplicate: false,
              insufficient: true,
              balance: currentBalance,
              actualDelta: 0,
              entryId: null,
            };
          }
        } else {
          return {
            applied: false,
            duplicate: false,
            insufficient: true,
            balance: currentBalance,
            actualDelta: 0,
            entryId: null,
          };
        }
      }

      const nextBalance = currentBalance + actualDelta;
      if (!Number.isSafeInteger(nextBalance)) {
        throw new Error('Nouveau solde hors limites numériques sûres.');
      }
      const entryId = crypto.randomUUID();

      // 3. Insertion de l'écriture ledger (source de vérité)
      await client.query(
        `INSERT INTO credit_ledger (
           id, account_id, delta, balance_after, entry_type,
           reference_type, reference_id, idempotency_key, description
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          entryId,
          accountId,
          actualDelta,
          nextBalance,
          entryType,
          referenceType,
          referenceId,
          idempotencyKey,
          description,
        ]
      );

      // 4. Mise à jour du solde matérialisé dans la même transaction
      await client.query(
        `UPDATE credit_balances SET balance = $2, updated_at = NOW() WHERE account_id = $1`,
        [accountId, nextBalance]
      );

      return {
        applied: true,
        duplicate: false,
        insufficient: false,
        balance: nextBalance,
        actualDelta,
        entryId,
      };
    };

    if (params.client) {
      return execute(params.client);
    }
    return withTransaction(this.pool, execute);
  }

  /**
   * Débite des crédits de façon atomique pour un appel API.
   */
  async debitCredits({ accountId, amount, requestId, description = 'Consultation /api/company' }) {
    return this.applyEntry({
      accountId,
      delta: -Math.abs(amount),
      entryType: 'usage',
      referenceType: 'api_request',
      referenceId: requestId,
      idempotencyKey: `usage:${requestId}`,
      description,
      allowPartialDebit: false,
    });
  }

  /**
   * Recrédite une opération en cas d'échec serveur post-débit (compensation tracée).
   */
  async refundFailedUsage({ accountId, amount, requestId, reason = 'Échec service amont' }) {
    return this.applyEntry({
      accountId,
      delta: Math.abs(amount),
      entryType: 'refund',
      referenceType: 'api_request_compensation',
      referenceId: requestId,
      idempotencyKey: `usage_refund:${requestId}`,
      description: reason,
    });
  }

  async listLedger(accountId, { limit = 20, offset = 0 } = {}) {
    const res = await this.pool.query(
      `SELECT id, delta, balance_after, entry_type, reference_type, reference_id, description, created_at
       FROM credit_ledger
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [accountId, limit, offset]
    );
    return res.rows;
  }
}

module.exports = {
  CreditsRepository,
};
