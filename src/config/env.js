'use strict';

const { z } = require('zod');
const { NETWORK_BY_ID, CDP_FACILITATOR_BASE_URL, LIMITS } = require('./constants');
const { isValidEvmAddress, isSafeHttpUrl, decimalToAtomicUnits } = require('../utils/validators');
const { parseStripeCreditPacks } = require('./pricing');

const { businessMode, resolveFiles } = require('./business');

const envSchema = z.object({
  API_EDITION: z.enum(['cloud', 'business']).default('cloud'),
  BUSINESS_DB_PASSWORD_FILE: z.string().trim().min(1).optional(),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  TRUST_PROXY: z
    .union([z.string(), z.number(), z.boolean()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return false;
      if (val === 'false' || val === false || val === '0' || val === 0) return false;
      if (val === 'true' || val === true) return 1;
      const num = Number(val);
      return Number.isSafeInteger(num) && num > 0 ? num : false;
    }),

  PUBLIC_BASE_URL: z.string().trim().optional(),
  CORS_ALLOWED_ORIGINS: z.string().trim().default(''),

  // Base de données PostgreSQL
  DATABASE_URL: z.string().trim().optional(),
  DATABASE_SSL: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

  // Sécurité clés API (poivre HMAC-SHA256)
  API_KEY_PEPPER: z.string().trim().optional(),

  // Protocole x402 + Coinbase CDP
  NETWORK: z.enum(['base', 'base-sepolia', 'eip155:8453', 'eip155:84532']).default('base-sepolia'),
  ALLOW_TESTNET_IN_PRODUCTION: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  WALLET_ADDRESS: z.string().trim().optional(),
  X402_PAY_TO: z.string().trim().optional(),
  PRICE_USDC: z
    .string()
    .trim()
    .default('0.15')
    .refine((val) => /^\d+(?:\.\d{1,6})?$/.test(val) && decimalToAtomicUnits(val, 6) > 0n, {
      message: 'PRICE_USDC doit être un montant décimal strictement positif (max 6 décimales).',
    }),
  CDP_API_KEY_ID: z.string().trim().optional(),
  CDP_API_KEY_SECRET: z.string().trim().optional(),
  CDP_FACILITATOR_URL: z.string().trim().default(CDP_FACILITATOR_BASE_URL),
  FACILITATOR_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(60_000)
    .default(LIMITS.DEFAULT_FACILITATOR_TIMEOUT_MS),

  // Crédits & Stripe Checkout
  CREDITS_PER_COMPANY_LOOKUP: z.coerce.number().int().min(1).max(1000).default(1),
  STRIPE_SECRET_KEY: z.string().trim().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().trim().optional(),
  STRIPE_CREDIT_PACKS_JSON: z.string().trim().optional(),
  STRIPE_SUCCESS_URL: z.string().trim().optional(),
  STRIPE_CANCEL_URL: z.string().trim().optional(),

  // API publique française & cache
  GOV_API_BASE_URL: z.string().trim().default('https://recherche-entreprises.api.gouv.fr'),
  GOV_API_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(30_000)
    .default(LIMITS.DEFAULT_UPSTREAM_TIMEOUT_MS),
  COMPANY_CACHE_TTL_MS: z.coerce.number().int().min(0).max(86_400_000 * 7).default(6 * 60 * 60 * 1000),
  COMPANY_CACHE_NEGATIVE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(10 * 60 * 1000),
  COMPANY_CACHE_MAX_ITEMS: z.coerce.number().int().min(10).max(50_000).default(2000),

  // Rate limiting
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  RATE_LIMIT_GLOBAL_MAX: z.coerce.number().int().min(1).max(10_000).default(120),
  RATE_LIMIT_COMPANY_MAX: z.coerce.number().int().min(1).max(1000).default(30),
  RATE_LIMIT_SEARCH_MAX: z.coerce.number().int().min(1).max(1000).default(20),
  RATE_LIMIT_BILLING_MAX: z.coerce.number().int().min(1).max(1000).default(15),
});

/**
 * Charge, valide et enrichit la configuration applicative (fail-fast).
 * Refuse tout démarrage incohérent ou dangereux en production.
 *
 * @param {NodeJS.ProcessEnv} [rawEnv=process.env]
 * @returns {object}
 */
function loadConfig(rawEnv = process.env) {
  const isBusiness = businessMode(rawEnv);
  const parsed = envSchema.safeParse(resolveFiles(rawEnv, ['API_KEY_PEPPER', 'DATABASE_URL']));
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`)
      .join('\n');
    throw new Error(`Configuration d'environnement invalide :\n${details}`);
  }

  const env = parsed.data;
  const isProduction = env.NODE_ENV === 'production';
  const isTest = env.NODE_ENV === 'test';
  const networkConfig = NETWORK_BY_ID[env.NETWORK];

  if (!networkConfig) {
    throw new Error(`Réseau non supporté : ${env.NETWORK}`);
  }

  // Interdit l'usage accidentel du testnet en production
  if (!isBusiness && isProduction && networkConfig.isTestnet && !env.ALLOW_TESTNET_IN_PRODUCTION) {
    throw new Error(
      "Sécurité : NETWORK=base-sepolia est interdit lorsque NODE_ENV=production (utilisez 'base', ou définissez explicitement ALLOW_TESTNET_IN_PRODUCTION=true)."
    );
  }

  // Interdit tout facilitateur de test (x402.org) en production
  if (!isBusiness && isProduction && !networkConfig.isTestnet) {
    const loweredUrl = env.CDP_FACILITATOR_URL.toLowerCase();
    if (loweredUrl.includes('x402.org/facilitator')) {
      throw new Error(
        'Sécurité : le facilitateur public de test x402.org/facilitator est interdit sur Base Mainnet.'
      );
    }
    if (!isSafeHttpUrl(env.CDP_FACILITATOR_URL, false)) {
      throw new Error('CDP_FACILITATOR_URL doit être une URL HTTPS valide en production.');
    }
  }

  if ((env.CDP_API_KEY_ID || env.CDP_API_KEY_SECRET) &&
      env.CDP_FACILITATOR_URL.replace(/\/+$/, '') !== CDP_FACILITATOR_BASE_URL) {
    throw new Error('CDP_FACILITATOR_URL doit cibler le facilitateur officiel pour les appels authentifiés.');
  }

  // Adresse bénéficiaire exclusivement depuis l'environnement (aucun fallback codé en dur)
  const payTo = env.X402_PAY_TO || env.WALLET_ADDRESS || null;
  if (payTo && !isValidEvmAddress(payTo)) {
    throw new Error(
      'X402_PAY_TO / WALLET_ADDRESS doit être une adresse EVM valide (format 0x + 40 caractères hex).'
    );
  }
  if (!isBusiness && isProduction && (!payTo || /^0x0{40}$/i.test(payTo))) {
    throw new Error(
      'Configuration manquante en production : X402_PAY_TO (ou WALLET_ADDRESS) est obligatoire.'
    );
  }

  // Identifiants CDP obligatoires en production mainnet
  if (!isBusiness && isProduction && !networkConfig.isTestnet) {
    if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
      throw new Error(
        'Configuration manquante en production : CDP_API_KEY_ID et CDP_API_KEY_SECRET sont obligatoires pour le facilitateur Coinbase CDP sur Base Mainnet.'
      );
    }
  }

  // URL publique canonique (évite Host Header Injection)
  const publicBaseUrl = env.PUBLIC_BASE_URL || (isProduction && !isBusiness ? null : `http://127.0.0.1:${env.PORT}`);
  if (isProduction && (!publicBaseUrl || !isSafeHttpUrl(publicBaseUrl, isBusiness))) {
    throw new Error(
      'Configuration manquante en production : PUBLIC_BASE_URL doit être une URL HTTPS valide.'
    );
  }
  if (publicBaseUrl && !isSafeHttpUrl(publicBaseUrl, !isProduction || isBusiness)) {
    throw new Error('PUBLIC_BASE_URL doit être une URL HTTP(S) valide.');
  }

  // Cohérence Stripe
  if (env.STRIPE_SECRET_KEY) {
    const stripeLive = /^(sk|rk)_live_.+$/.test(env.STRIPE_SECRET_KEY);
    const stripeTest = /^(sk|rk)_test_.+$/.test(env.STRIPE_SECRET_KEY);
    if (!stripeLive && !stripeTest) throw new Error('Format STRIPE_SECRET_KEY invalide.');
    const liveDeployment = isProduction && !networkConfig.isTestnet && !env.ALLOW_TESTNET_IN_PRODUCTION;
    if (stripeLive && !liveDeployment) {
      throw new Error('Clé Stripe live interdite hors production Base Mainnet.');
    }
    if (stripeTest && isProduction && !networkConfig.isTestnet) {
      throw new Error('Une clé Stripe test est interdite sur Base Mainnet en production.');
    }
    if (!env.STRIPE_WEBHOOK_SECRET && !isTest) {
      throw new Error('STRIPE_WEBHOOK_SECRET est obligatoire lorsque STRIPE_SECRET_KEY est défini.');
    }
  }

  // Validation JSON des packs Stripe
  parseStripeCreditPacks(env.STRIPE_CREDIT_PACKS_JSON);

  // Validation URLs Stripe
  if (env.STRIPE_SUCCESS_URL && !isSafeHttpUrl(env.STRIPE_SUCCESS_URL, !isProduction)) {
    throw new Error('STRIPE_SUCCESS_URL doit utiliser HTTPS.');
  }
  if (env.STRIPE_CANCEL_URL && !isSafeHttpUrl(env.STRIPE_CANCEL_URL, !isProduction)) {
    throw new Error('STRIPE_CANCEL_URL doit utiliser HTTPS.');
  }

  // Validation poivre clés API
  if ((isProduction || isBusiness) && (!env.API_KEY_PEPPER || env.API_KEY_PEPPER.length < 32)) {
    throw new Error(
      'Configuration manquante en production : API_KEY_PEPPER doit contenir au moins 32 caractères.'
    );
  }
  if (env.API_KEY_PEPPER && env.API_KEY_PEPPER.length < 16) {
    throw new Error('API_KEY_PEPPER doit contenir au moins 16 caractères.');
  }

  // Validation URL API gouvernementale
  if (!isSafeHttpUrl(env.GOV_API_BASE_URL, !isProduction)) {
    throw new Error('GOV_API_BASE_URL doit utiliser HTTPS en production.');
  }

  // Validation liste blanche CORS
  const corsAllowedOrigins = env.CORS_ALLOWED_ORIGINS
    ? env.CORS_ALLOWED_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : [];

  return Object.freeze({
    ...env,
    isBusiness,
    isProduction,
    isTest,
    networkConfig,
    X402_PAY_TO: payTo,
    PUBLIC_BASE_URL: publicBaseUrl ? publicBaseUrl.replace(/\/+$/, '') : null,
    GOV_API_BASE_URL: env.GOV_API_BASE_URL.replace(/\/+$/, ''),
    CDP_FACILITATOR_URL: env.CDP_FACILITATOR_URL.replace(/\/+$/, ''),
    corsAllowedOrigins,
    PRICE_USDC_ATOMIC: decimalToAtomicUnits(env.PRICE_USDC, 6).toString(),
  });
}

module.exports = {
  loadConfig,
  envSchema,
};
