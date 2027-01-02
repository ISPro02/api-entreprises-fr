'use strict';

const crypto = require('crypto');

/**
 * Repository des transactions de paiement unifiées (Stripe & x402),
 * événements Stripe (idempotence) et règlements x402 (anti-replay).
 */
class PaymentsRepository {
  /**
   * @param {import('pg').Pool} pool
   */
  constructor(pool) {
    this.pool = pool;
  }

  /**
   * Tente d'enregistrer un événement Stripe. Retourne false s'il a déjà été reçu.
   */
  async claimStripeEvent(client, { eventId, eventType, apiVersion = null, payloadSha256 }) {
    const res = await client.query(
      `INSERT INTO stripe_events (event_id, event_type, api_version, processing_status, payload_sha256)
       VALUES ($1, $2, $3, 'received', $4)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, eventType, apiVersion, payloadSha256]
    );
    return res.rows.length > 0;
  }

  async markStripeEventStatus(client, eventId, status, errorMessage = null) {
    await client.query(
      `UPDATE stripe_events
       SET processing_status = $2,
           error_message = $3,
           processed_at = NOW()
       WHERE event_id = $1`,
      [eventId, status, errorMessage ? String(errorMessage).slice(0, 500) : null]
    );
  }

  /**
   * Enregistre ou met à jour une transaction de paiement (idempotent sur provider + external_id).
   */
  async upsertPaymentTransaction(
    clientOrPool,
    {
      accountId = null,
      provider,
      externalId,
      type,
      status,
      amountMinor,
      currency,
      creditsDelta = 0,
      metadata = {},
    }
  ) {
    const id = crypto.randomUUID();
    const res = await clientOrPool.query(
      `INSERT INTO payment_transactions (
         id, account_id, provider, external_id, type, status,
         amount_minor, currency, credits_delta, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       ON CONFLICT (provider, external_id) DO UPDATE SET
         status = CASE WHEN payment_transactions.status IN ('refunded', 'disputed') OR (payment_transactions.status = 'completed' AND EXCLUDED.status IN ('pending', 'failed')) THEN payment_transactions.status ELSE EXCLUDED.status END,
         amount_minor = CASE WHEN EXCLUDED.status = 'completed' AND payment_transactions.status IN ('pending', 'failed') THEN EXCLUDED.amount_minor ELSE payment_transactions.amount_minor END,
         currency = CASE WHEN EXCLUDED.status = 'completed' AND payment_transactions.status IN ('pending', 'failed') THEN EXCLUDED.currency ELSE payment_transactions.currency END,
         credits_delta = CASE
           WHEN EXCLUDED.credits_delta <> 0 THEN EXCLUDED.credits_delta
           ELSE payment_transactions.credits_delta
         END,
         metadata = payment_transactions.metadata || EXCLUDED.metadata,
         updated_at = NOW()
       RETURNING *`,
      [
        id,
        accountId,
        provider,
        externalId,
        type,
        status,
        amountMinor,
        String(currency).toUpperCase(),
        creditsDelta,
        JSON.stringify(metadata),
      ]
    );
    return res.rows[0];
  }

  async findPaymentByExternalId(provider, externalId, clientOrPool = this.pool) {
    const res = await clientOrPool.query(
      `SELECT * FROM payment_transactions WHERE provider = $1 AND external_id = $2 LIMIT 1`,
      [provider, externalId]
    );
    return res.rows[0] || null;
  }

  async listTransactionsByAccount(accountId, { limit = 20, offset = 0 } = {}) {
    const res = await this.pool.query(
      `SELECT id, provider, external_id, type, status, amount_minor, currency, credits_delta, metadata, created_at, updated_at
       FROM payment_transactions
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [accountId, limit, offset]
    );
    return res.rows;
  }

  /**
   * Réserve un nonce x402 en base avant appel de règlement (anti-replay strict).
   * Retourne false si le triplet (network, payer_address, nonce) existe déjà.
   */
  async claimX402Nonce({
    network,
    payerAddress,
    payToAddress,
    assetAddress,
    amountAtomic,
    nonce,
    endpoint,
    requestId = null,
  }) {
    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO x402_transactions (
         id, network, payer_address, pay_to_address, asset_address,
         amount_atomic, nonce, status, endpoint, request_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)
       ON CONFLICT (network, payer_address, nonce) DO NOTHING
       RETURNING id`,
      [
        id,
        network,
        payerAddress.toLowerCase(),
        payToAddress.toLowerCase(),
        assetAddress.toLowerCase(),
        String(amountAtomic),
        nonce.toLowerCase(),
        endpoint,
        requestId,
      ]
    );
    return res.rows.length > 0 ? res.rows[0].id : null;
  }

  async finalizeX402Transaction({ network, payerAddress, nonce, status, txHash = null, errorReason = null }, client = this.pool) {
    const result = await client.query(
      `UPDATE x402_transactions
       SET status = $4::varchar,
           tx_hash = COALESCE($5, tx_hash),
           error_reason = $6,
           settled_at = CASE WHEN $4::varchar = 'settled' THEN NOW() ELSE settled_at END
       WHERE network = $1 AND payer_address = $2 AND nonce = $3
         AND status <> 'settled' RETURNING id`,
      [
        network,
        payerAddress.toLowerCase(),
        nonce.toLowerCase(),
        status,
        txHash,
        errorReason ? String(errorReason).slice(0, 255) : null,
      ]
    );
    return result.rows.length === 1;
  }
}

module.exports = {
  PaymentsRepository,
};
