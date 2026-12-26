'use strict';

const { withTransaction } = require('../../database/pool');

/**
 * Garde anti-replay hybride (PostgreSQL + mémoire in-flight) pour éviter le double
 * traitement d'un même nonce EIP-3009 lors de requêtes concurrentes x402.
 */
class SettlementGuard {
  /**
   * @param {object} [deps]
   * @param {import('../../database/repositories/paymentsRepo').PaymentsRepository|null} [deps.paymentsRepo]
   * @param {import('pino').Logger} [deps.logger]
   */
  constructor({ paymentsRepo = null, logger = null } = {}) {
    this.paymentsRepo = paymentsRepo;
    this.logger = logger;
    this.inFlight = new Set();
  }

  _key(network, payer, nonce) {
    return `${network}:${String(payer).toLowerCase()}:${String(nonce).toLowerCase()}`;
  }

  /**
   * Réserve un triplet (network, payer, nonce).
   * Retourne false si déjà en cours de traitement ou déjà enregistré en base.
   */
  async claim({ network, payerAddress, payToAddress, assetAddress, amountAtomic, nonce, endpoint, requestId }) {
    const key = this._key(network, payerAddress, nonce);
    if (this.inFlight.has(key)) {
      return { allowed: false, reason: 'duplicate_in_flight' };
    }
    this.inFlight.add(key);

    if (this.paymentsRepo) {
      try {
        const id = await this.paymentsRepo.claimX402Nonce({
          network,
          payerAddress,
          payToAddress,
          assetAddress,
          amountAtomic,
          nonce,
          endpoint,
          requestId,
        });
        if (!id) {
          this.inFlight.delete(key);
          return { allowed: false, reason: 'duplicate_nonce' };
        }
      } catch (err) {
        this.inFlight.delete(key);
        if (this.logger) {
          this.logger.error({ err: { message: err.message } }, 'Erreur DB lors de la réservation nonce x402');
        }
        throw err;
      }
    }

    return { allowed: true, key };
  }

  async recordSettled({ network, payerAddress, payToAddress, assetAddress, amountAtomic, nonce, txHash, endpoint, requestId }) {
    const key = this._key(network, payerAddress, nonce);
    this.inFlight.delete(key);

    if (!this.paymentsRepo) return;

    return withTransaction(this.paymentsRepo.pool, async client => {
      const updated = await this.paymentsRepo.finalizeX402Transaction({
        network,
        payerAddress,
        nonce,
        status: 'settled',
        txHash,
      }, client);
      if (!updated) return false;

      await this.paymentsRepo.upsertPaymentTransaction(client, {
        accountId: null,
        provider: 'x402',
        externalId: txHash || `${network}:${payerAddress}:${nonce}`,
        type: 'per_request',
        status: 'completed',
        amountMinor: Number(amountAtomic),
        currency: 'USDC',
        creditsDelta: 0,
        metadata: {
          network,
          payer_address: payerAddress,
          pay_to_address: payToAddress,
          asset_address: assetAddress,
          amount_atomic: String(amountAtomic),
          endpoint,
          request_id: requestId,
          tx_hash: txHash,
        },
      });
      return true;
    });
  }

  async recordFailed({ network, payerAddress, nonce, errorReason }) {
    const key = this._key(network, payerAddress, nonce);
    this.inFlight.delete(key);

    if (!this.paymentsRepo) return;

    await this.paymentsRepo.finalizeX402Transaction({
      network,
      payerAddress,
      nonce,
      status: 'failed',
      errorReason,
    });
  }
}

module.exports = {
  SettlementGuard,
};
