'use strict';

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

/**
 * Construit un limiteur de débit Express standardisé avec réponse JSON cohérente.
 */
function createLimiter({ windowMs, max, keyGenerator, message, skip }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip,
    ...(keyGenerator ? { keyGenerator } : {}),
    handler: (req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: message || 'Trop de requêtes. Veuillez patienter avant de réessayer.',
          request_id: req.id || null,
        },
      });
    },
  });
}

/**
 * Crée l'ensemble des limiteurs de débit (global IP, /api/company par compte ou IP,
 * aperçu recherche, facturation Stripe).
 */
function createRateLimiters(config) {
  const windowMs = config.RATE_LIMIT_WINDOW_MS;

  const globalLimiter = createLimiter({
    windowMs,
    max: config.RATE_LIMIT_GLOBAL_MAX,
    skip: (req) => req.path === '/health' || req.path === '/api/stripe/webhook',
    message: 'Limite globale de requêtes atteinte. Veuillez réessayer ultérieurement.',
  });

  const companyLimiter = createLimiter({
    windowMs,
    max: config.RATE_LIMIT_COMPANY_MAX,
    // Clé par compte authentifié si présent, sinon fallback IP standard du module
    keyGenerator: (req) => (req.auth ? `acct:${req.auth.accountId}` : ipKeyGenerator(req.ip)),
    message: "Limite de requêtes atteinte sur /api/company. Veuillez patienter.",
  });

  const searchPreviewLimiter = createLimiter({
    windowMs,
    max: config.RATE_LIMIT_SEARCH_MAX,
    message: "Limite de requêtes atteinte sur l'aperçu gratuit de recherche.",
  });

  const billingLimiter = createLimiter({
    windowMs,
    max: config.RATE_LIMIT_BILLING_MAX,
    keyGenerator: (req) => (req.auth ? `acct:${req.auth.accountId}` : ipKeyGenerator(req.ip)),
    message: 'Trop de tentatives de facturation. Veuillez patienter.',
  });

  return {
    globalLimiter,
    companyLimiter,
    searchPreviewLimiter,
    billingLimiter,
  };
}

module.exports = {
  createRateLimiters,
};
