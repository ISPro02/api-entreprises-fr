'use strict';

/**
 * Service de consultation de compte authentifié (solde de crédits & historique).
 */
class AccountService {
  /**
   * @param {object} deps
   * @param {import('../database/repositories/creditsRepo').CreditsRepository} deps.creditsRepo
   * @param {import('../database/repositories/paymentsRepo').PaymentsRepository} deps.paymentsRepo
   */
  constructor({ creditsRepo, paymentsRepo }) {
    this.creditsRepo = creditsRepo;
    this.paymentsRepo = paymentsRepo;
  }

  async getCreditsSummary(accountId) {
    const balance = await this.creditsRepo.getBalance(accountId);
    const ledgerBalance = await this.creditsRepo.computeLedgerBalance(accountId);

    return {
      account_id: accountId,
      credits: balance.balance,
      ledger_consistent: balance.balance === ledgerBalance,
      updated_at: balance.updatedAt,
    };
  }

  async getTransactionsHistory(accountId, { limit = 20, offset = 0 } = {}) {
    const [transactions, ledgerEntries] = await Promise.all([
      this.paymentsRepo.listTransactionsByAccount(accountId, { limit, offset }),
      this.creditsRepo.listLedger(accountId, { limit, offset }),
    ]);

    return {
      account_id: accountId,
      pagination: { limit, offset },
      transactions: transactions.map((t) => ({
        id: t.id,
        provider: t.provider,
        external_id: t.external_id,
        type: t.type,
        status: t.status,
        amount_minor: Number(t.amount_minor),
        currency: t.currency,
        credits_delta: Number(t.credits_delta),
        created_at: t.created_at,
        updated_at: t.updated_at,
      })),
      credit_ledger: ledgerEntries.map((e) => ({
        id: e.id,
        delta: Number(e.delta),
        balance_after: Number(e.balance_after),
        entry_type: e.entry_type,
        reference_type: e.reference_type,
        reference_id: e.reference_id,
        description: e.description,
        created_at: e.created_at,
      })),
    };
  }
}

module.exports = {
  AccountService,
};
