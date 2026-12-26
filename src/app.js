'use strict';

const express = require('express');
const { loadConfig } = require('./config/env');
const { buildPricingCatalog } = require('./config/pricing');
const { createLogger } = require('./config/logger');
const { createPool } = require('./database/pool');
const { UsersRepository } = require('./database/repositories/usersRepo');
const { CreditsRepository } = require('./database/repositories/creditsRepo');
const { PaymentsRepository } = require('./database/repositories/paymentsRepo');
const { UsageRepository } = require('./database/repositories/usageRepo');
const { InseeProvider } = require('./providers/inseeProvider');
const { CompaniesService } = require('./services/companiesService');
const {
  requestIdMiddleware,
  createHelmetMiddleware,
  createCorsMiddleware,
  createHttpLoggerMiddleware,
} = require('./middleware/security');
const { createRateLimiters } = require('./middleware/rateLimit');
const { createAuthMiddlewares } = require('./middleware/auth');
const { notFoundHandler, createErrorHandler } = require('./middleware/errorHandler');
const { createHealthControllers } = require('./controllers/healthController');
const { createMetaControllers } = require('./controllers/metaController');
const { createCompanyControllers } = require('./controllers/companyController');
const { createStripeControllers } = require('./controllers/stripeController');
const { createAccountControllers } = require('./controllers/accountController');
const { createRoutes } = require('./routes');

function createCloudServices({ config, overrides, pool, usersRepo, creditsRepo, paymentsRepo, usageRepo, pricingCatalog, logger }) {
  const { AccountService } = require('./services/accountService');
  const { StripeService } = require('./services/stripeService');
  const { createStripeClient } = require('./payments/stripe/stripeClient');
  const { StripeWebhookHandler } = require('./payments/stripe/webhookHandler');
  const { SettlementGuard } = require('./payments/x402/settlementGuard');
  const { createX402CompanyMiddleware } = require('./services/x402Service');

  const accountService =
    overrides.accountService ||
    (creditsRepo && paymentsRepo ? new AccountService({ creditsRepo, paymentsRepo }) : null);

  // Stripe Checkout & Webhooks
  const stripeClient =
    overrides.stripeClient !== undefined
      ? overrides.stripeClient
      : config.STRIPE_SECRET_KEY
        ? createStripeClient(config)
        : null;

  const webhookHandler =
    pool && creditsRepo && paymentsRepo && usageRepo
      ? new StripeWebhookHandler({ pool, creditsRepo, paymentsRepo, usageRepo, logger })
      : null;

  const stripeService =
    overrides.stripeService ||
    new StripeService({
      config,
      pricingCatalog,
      stripeClient,
      webhookHandler,
      usersRepo,
      paymentsRepo,
    });

  // x402 v2 + Coinbase CDP + garde anti-replay
  const settlementGuard =
    overrides.settlementGuard || new SettlementGuard({ paymentsRepo, logger });

  const x402CompanyMiddleware =
    overrides.x402CompanyMiddleware ||
    createX402CompanyMiddleware({
      config,
      settlementGuard,
      facilitatorClientOverride: overrides.facilitatorClientOverride || null,
      syncFacilitatorOnStart:
        overrides.syncFacilitatorOnStart !== undefined ? overrides.syncFacilitatorOnStart : true,
      logger,
    });

  return { accountService, stripeService, x402CompanyMiddleware };
}

/**
 * Factory Express injectable et testable (aucun appel `listen` ici).
 *
 * @param {object} [overrides]
 * @returns {{ app: import('express').Express, config: object, logger: import('pino').Logger, pool: import('pg').Pool|null, close: () => Promise<void> }}
 */
function createApp(overrides = {}) {
  const config = overrides.config || loadConfig(overrides.env || process.env);
  const logger = overrides.logger || createLogger({ level: config.LOG_LEVEL });
  const pricingCatalog = config.isBusiness ? null : overrides.pricingCatalog || buildPricingCatalog(config);

  // Base PostgreSQL (pool injecté en tests, créé via DATABASE_URL sinon)
  const pool =
    overrides.pool !== undefined
      ? overrides.pool
      : config.DATABASE_URL || config.BUSINESS_DB_PASSWORD_FILE
        ? createPool(config, logger)
        : null;

  if (config.isBusiness && !pool) throw new Error('Business requires PostgreSQL.');
  if (config.isProduction && !pool) {
    throw new Error('DATABASE_URL obligatoire pour la persistance des paiements en production.');
  }

  const usersRepo =
    overrides.usersRepo ||
    (pool && config.API_KEY_PEPPER ? new UsersRepository(pool, config.API_KEY_PEPPER) : null);
  const creditsRepo = config.isBusiness ? null : overrides.creditsRepo || (pool ? new CreditsRepository(pool) : null);
  const paymentsRepo = config.isBusiness ? null : overrides.paymentsRepo || (pool ? new PaymentsRepository(pool) : null);
  const usageRepo = overrides.usageRepo || (pool ? new UsageRepository(pool) : null);

  // Provider & services métier
  const inseeProvider =
    overrides.inseeProvider ||
    new InseeProvider({
      baseUrl: config.GOV_API_BASE_URL,
      timeoutMs: config.GOV_API_TIMEOUT_MS,
      fetchImpl: overrides.fetchImpl,
      requestsPerSecond: config.isBusiness ? 7 : 0,
    });

  const companiesService =
    overrides.companiesService ||
    new CompaniesService({
      inseeProvider,
      cacheOptions: {
        ttlMs: config.COMPANY_CACHE_TTL_MS,
        negativeTtlMs: config.COMPANY_CACHE_NEGATIVE_TTL_MS,
        maxItems: config.COMPANY_CACHE_MAX_ITEMS,
      },
    });

  const { accountService, stripeService, x402CompanyMiddleware } = config.isBusiness
    ? {}
    : createCloudServices({ config, overrides, pool, usersRepo, creditsRepo, paymentsRepo, usageRepo, pricingCatalog, logger });

  // Application Express
  const app = express();
  app.disable('x-powered-by');
  if (config.TRUST_PROXY !== false) {
    app.set('trust proxy', config.TRUST_PROXY);
  }

  // Middlewares de sécurité & observabilité
  app.use(requestIdMiddleware);
  app.use(createHelmetMiddleware());
  app.use(createCorsMiddleware(config));
  if (!config.isTest) {
    app.use(createHttpLoggerMiddleware(logger, { privateAccess: config.isBusiness }));
  }

  const rateLimiters = createRateLimiters(config);
  app.use(rateLimiters.globalLimiter);

  const authMiddlewares = createAuthMiddlewares(usersRepo);

  if ((overrides.env || process.env).MCP_HTTP_ENABLED === 'true') {
    const { createRemoteRouter } = require('./mcp/http');
    app.use('/mcp', createRemoteRouter({
      config, authMiddlewares, rateLimiters, companiesService, creditsRepo, logger,
    }));
  }

  const controllers = {
    health: createHealthControllers({ config, pool }),
    meta: createMetaControllers({ config, pricingCatalog }),
    company: createCompanyControllers({
      config,
      companiesService,
      creditsRepo,
      usageRepo,
    }),
    stripe: config.isBusiness ? null : createStripeControllers({ stripeService }),
    account: config.isBusiness ? null : createAccountControllers({ accountService }),
  };

  app.use(
    createRoutes({
      config,
      controllers,
      authMiddlewares,
      rateLimiters,
      x402CompanyMiddleware,
    })
  );

  // 404 & gestion centralisée des erreurs
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  async function close() {
    if (pool && typeof pool.end === 'function') {
      await pool.end();
    }
  }

  return { app, config, logger, pool, close };
}

module.exports = {
  createApp,
};
