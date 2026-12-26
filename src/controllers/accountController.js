'use strict';

/**
 * Contrôleurs de consultation de compte (authentification API key obligatoire).
 */
function createAccountControllers({ accountService }) {
  async function getCredits(req, res, next) {
    try {
      const summary = await accountService.getCreditsSummary(req.auth.accountId);
      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  }

  async function getTransactions(req, res, next) {
    try {
      const { limit, offset } = req.validated.query;
      const history = await accountService.getTransactionsHistory(req.auth.accountId, {
        limit,
        offset,
      });
      res.status(200).json(history);
    } catch (err) {
      next(err);
    }
  }

  return { getCredits, getTransactions };
}

module.exports = {
  createAccountControllers,
};
