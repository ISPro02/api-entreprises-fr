'use strict';

const express = require('express');
const { validateRequest } = require('../middleware/validate');
const { companyQuerySchema, companySearchPreviewSchema } = require('../validators/companySchemas');
const { createCheckoutBodySchema, transactionsQuerySchema } = require('../validators/stripeSchemas');

/**
 * Assemble toutes les routes REST avec leur politique d'accès, validation,
 * rate limiting et monétisation explicites.
 */
function createRoutes({
  config,
  controllers,
  authMiddlewares,
  rateLimiters,
  x402CompanyMiddleware,
}) {
  const router = express.Router();

  // --- Routes publiques gratuites ---
  router.get('/', controllers.meta.root);
  router.get('/health', controllers.health.health);
  router.get('/ready', controllers.health.ready);
  // Business has an explicit allowlist. New Cloud routes never become accessible by default.
  if (config.isBusiness) {
    const read = authMiddlewares.requireApiKeyAuth('company:read');
    router.use((req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      if (req.get('payment-signature') !== undefined || req.get('x-payment') !== undefined) {
        return res.sendStatus(400);
      }
      next();
    });
    router.get('/api/companies/search', read, rateLimiters.searchPreviewLimiter,
      validateRequest('query', companySearchPreviewSchema), controllers.company.searchPreview);
    router.get('/api/company', read, rateLimiters.companyLimiter,
      validateRequest('query', companyQuerySchema), controllers.company.lookupCompany);
    return router;
  }

  router.get('/api/pricing', controllers.meta.pricing);

  // Aperçu gratuit pour désambiguïser une recherche et obtenir le SIREN exact
  router.get(
    '/api/companies/search',
    rateLimiters.searchPreviewLimiter,
    validateRequest('query', companySearchPreviewSchema),
    controllers.company.searchPreview
  );

  // --- Route commerciale hybride (Clé API crédits Stripe OU x402 USDC Base) ---
  // Ordre crucial :
  //   1. Authentification optionnelle API key (rejet 401 si clé fournie mais invalide)
  //   2. Rate limiting (par compte ou par IP)
  //   3. Validation stricte de `q` AVANT le middleware x402 (retour 400 sans facturer ni appeler CDP)
  //   4. Paiement x402 (ignoré si `req.auth` est présent)
  //   5. Contrôleur métier (débit crédits atomique si `req.auth`, cache LRU, appel API gouv)
  router.get(
    '/api/company',
    (req, res, next) => {
      // Only dispatch the exact method and resource covered by the payment policy.
      if (req.method !== 'GET') return res.set('Allow', 'GET').sendStatus(405);
      if (req.path !== '/api/company') return res.sendStatus(404);
      const hasKey = req.get('authorization') !== undefined || req.get('x-api-key') !== undefined;
      const hasPayment = req.get('payment-signature') !== undefined || req.get('x-payment') !== undefined;
      if (hasKey && hasPayment) return res.sendStatus(400);
      next();
    },
    authMiddlewares.optionalApiKeyAuth,
    rateLimiters.companyLimiter,
    validateRequest('query', companyQuerySchema),
    x402CompanyMiddleware,
    controllers.company.lookupCompany
  );

  // --- Routes Stripe Checkout (authentifiées) ---
  router.post(
    '/api/stripe/checkout',
    express.json({ limit: '10kb' }),
    authMiddlewares.requireApiKeyAuth('billing:write'),
    rateLimiters.billingLimiter,
    validateRequest('body', createCheckoutBodySchema(!config.isProduction)),
    controllers.stripe.createCheckout
  );

  // --- Webhook Stripe (corps HTTP brut obligatoire pour vérification HMAC) ---
  router.post(
    '/api/stripe/webhook',
    express.raw({ type: 'application/json', limit: '256kb' }),
    controllers.stripe.handleWebhook
  );

  // --- Routes de compte authentifiées ---
  router.get(
    '/api/account/credits',
    authMiddlewares.requireApiKeyAuth('account:read'),
    rateLimiters.billingLimiter,
    controllers.account.getCredits
  );

  router.get(
    '/api/account/transactions',
    authMiddlewares.requireApiKeyAuth('account:read'),
    rateLimiters.billingLimiter,
    validateRequest('query', transactionsQuerySchema),
    controllers.account.getTransactions
  );

  return router;
}

module.exports = {
  createRoutes,
};
