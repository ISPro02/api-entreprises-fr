'use strict';

const { z } = require('zod');
const { decimalToAtomicUnits } = require('../utils/validators');

const stripePackSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/),
  label: z.string().trim().min(1).max(120),
  credits: z.number().int().positive(),
  stripePriceId: z.string().trim().min(1),
  currency: z.string().trim().min(3).max(3).optional(),
  amountMinor: z.number().int().nonnegative().optional(),
});

/**
 * Analyse la variable STRIPE_CREDIT_PACKS_JSON (JSON array).
 * Aucun tarif commercial arbitraire n'est codé en dur : si la variable est vide,
 * Stripe Checkout renvoie simplement qu'aucun pack n'est configuré.
 *
 * Exemple :
 * [{"id":"starter","label":"Pack Starter","credits":50,"stripePriceId":"price_xxx"}]
 *
 * @param {string|undefined} rawJson
 * @returns {Array<object>}
 */
function parseStripeCreditPacks(rawJson) {
  if (!rawJson || !String(rawJson).trim()) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`STRIPE_CREDIT_PACKS_JSON invalide (JSON malformé) : ${err.message}`, { cause: err });
  }

  const packs = z.array(stripePackSchema).parse(parsed);
  const seenIds = new Set();
  for (const pack of packs) {
    if (seenIds.has(pack.id)) {
      throw new Error(`Identifiant de pack Stripe dupliqué : "${pack.id}"`);
    }
    seenIds.add(pack.id);
  }
  return packs;
}

/**
 * Construit le modèle de tarification unifié à partir de la configuration validée.
 *
 * @param {object} config
 * @returns {object}
 */
function buildPricingCatalog(config) {
  const amountAtomic = decimalToAtomicUnits(config.PRICE_USDC, 6).toString();
  const stripePacks = parseStripeCreditPacks(config.STRIPE_CREDIT_PACKS_JSON);

  return {
    x402: {
      enabled: Boolean(config.X402_PAY_TO),
      protocol: 'x402',
      version: 2,
      scheme: 'exact',
      network: config.networkConfig.id,
      networkCaip2: config.networkConfig.caip2,
      chainId: config.networkConfig.chainId,
      isTestnet: config.networkConfig.isTestnet,
      asset: config.networkConfig.usdcAddress,
      assetSymbol: 'USDC',
      assetDecimals: config.networkConfig.usdcDecimals,
      priceUsdc: config.PRICE_USDC,
      amountAtomic,
      payTo: config.X402_PAY_TO,
    },
    stripe: {
      enabled: Boolean(config.STRIPE_SECRET_KEY) && stripePacks.length > 0,
      mode: config.STRIPE_SECRET_KEY
        ? config.STRIPE_SECRET_KEY.startsWith('sk_live_')
          ? 'live'
          : 'test'
        : 'disabled',
      packs: stripePacks.map((p) => ({
        id: p.id,
        label: p.label,
        credits: p.credits,
        stripePriceId: p.stripePriceId,
        currency: p.currency ? p.currency.toLowerCase() : null,
        amountMinor: p.amountMinor ?? null,
      })),
    },
    credits: {
      costPerCompanyLookup: config.CREDITS_PER_COMPANY_LOOKUP,
    },
  };
}

module.exports = {
  parseStripeCreditPacks,
  buildPricingCatalog,
};
