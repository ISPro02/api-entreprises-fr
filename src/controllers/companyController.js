'use strict';

const { randomUUID } = require('node:crypto');
const { ForbiddenError, PaymentRequiredError } = require('../utils/errors');
const { sha256Hex } = require('../utils/crypto');

/**
 * Contrôleurs REST pour la recherche et la consultation des entreprises françaises.
 * Supporte la monétisation hybride :
 *   - Si `req.auth` est présent (clé API valide) : débit atomique de crédits dans le ledger
 *     AVANT l'appel, avec remboursement compensatoire automatique si erreur serveur 5xx.
 *   - Sinon : géré par le middleware x402 (USDC sur Base via Coinbase CDP).
 */
function createCompanyControllers({
  config,
  companiesService,
  creditsRepo,
  usageRepo,
}) {
  async function searchPreview(req, res, next) {
    const start = Date.now();
    try {
      const { q, limit } = req.validated.query;
      const { payload, cacheHit, queryType } = await companiesService.searchPreview(q, limit);

      res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
      if (!config.isBusiness) res.setHeader('X-Payment-Method', 'free');
      res.status(200).json(payload);

      if (usageRepo) {
        usageRepo
          .recordUsage({
            accountId: req.auth?.accountId || null,
            apiKeyId: req.auth?.apiKeyId || null,
            requestId: req.id,
            method: req.method,
            endpoint: '/api/companies/search',
            paymentMethod: config.isBusiness ? 'none' : 'free',
            statusCode: 200,
            cacheHit,
            latencyMs: Date.now() - start,
            queryType,
            clientIpHash: !config.isBusiness && req.ip ? sha256Hex(req.ip) : null,
          })
          .catch(() => {});
      }
    } catch (err) {
      next(err);
    }
  }

  async function lookupCompany(req, res, next) {
    const start = Date.now();
    const { q } = req.validated.query;
    const isCreditAuth = !config.isBusiness && Boolean(req.auth);
    const creditCost = config.CREDITS_PER_COMPANY_LOOKUP;
    // Client correlation headers must never determine ledger identity.
    const operationId = randomUUID();
    let debited = false;
    let remainingCredits = null;

    try {
      if (config.isBusiness && !req.auth?.scopes?.includes('company:read')) {
        throw new ForbiddenError('Permission company:read requise.');
      }
      // Parcours Crédits (clé API authentifiée)
      if (isCreditAuth) {
        if (!req.auth.scopes?.includes('company:read')) {
          throw new ForbiddenError('Permission company:read requise.');
        }
        if (!creditsRepo) {
          throw new PaymentRequiredError('Système de crédits indisponible.');
        }

        const debit = await creditsRepo.debitCredits({
          accountId: req.auth.accountId,
          amount: creditCost,
          requestId: operationId,
          description: 'Consultation /api/company',
        });

        if (debit.insufficient) {
          throw new PaymentRequiredError('Solde de crédits insuffisant.', {
            required_credits: creditCost,
            available_credits: debit.balance,
            checkout_endpoint: 'POST /api/stripe/checkout',
          });
        }

        if (!debit.applied) throw new PaymentRequiredError('Débit non confirmé.');
        debited = true;
        remainingCredits = debit.balance;
      }

      const { payload, cacheHit, queryType } = await companiesService.lookupCompany(q);

      res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
      if (!config.isBusiness) res.setHeader('X-Payment-Method', isCreditAuth ? 'credits' : 'x402');
      if (remainingCredits !== null) {
        res.setHeader('X-Credits-Remaining', String(remainingCredits));
      }

      res.status(200).json(payload);

      if (usageRepo) {
        usageRepo
          .recordUsage({
            accountId: req.auth?.accountId || null,
            apiKeyId: req.auth?.apiKeyId || null,
            requestId: req.id,
            method: req.method,
            endpoint: '/api/company',
            paymentMethod: config.isBusiness ? 'none' : isCreditAuth ? 'credits' : 'x402',
            statusCode: 200,
            cacheHit,
            latencyMs: Date.now() - start,
            queryType,
            clientIpHash: !config.isBusiness && req.ip ? sha256Hex(req.ip) : null,
          })
          .catch(() => {});
      }
    } catch (err) {
      // Ne jamais facturer une erreur client (400/404) ou serveur (5xx)
      if (debited && creditsRepo && req.auth) {
        // A lost acknowledgement can hide a committed refund. Reuse its ledger key.
        const refund = {
          accountId: req.auth.accountId,
          amount: creditCost,
          requestId: operationId,
          reason: 'Annulation débit de consultation',
        };
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const result = await creditsRepo.refundFailedUsage(refund);
            if (result.applied || result.duplicate) break;
          } catch {
            // Preserve the original upstream error and never log raw database errors.
          }
          if (attempt === 2) {
            req.log?.error({ operationId, requestId: req.id }, 'REST refund requires reconciliation');
            if (!res.headersSent) res.setHeader('X-Refund-Review', operationId);
          }
        }
      }

      if (usageRepo) {
        usageRepo
          .recordUsage({
            accountId: req.auth?.accountId || null,
            apiKeyId: req.auth?.apiKeyId || null,
            requestId: req.id,
            method: req.method,
            endpoint: '/api/company',
            paymentMethod: isCreditAuth ? 'credits' : 'none',
            statusCode: err.statusCode || 500,
            cacheHit: false,
            latencyMs: Date.now() - start,
            clientIpHash: !config.isBusiness && req.ip ? sha256Hex(req.ip) : null,
          })
          .catch(() => {});
      }

      next(err);
    }
  }

  return {
    searchPreview,
    lookupCompany,
  };
}

module.exports = {
  createCompanyControllers,
};
