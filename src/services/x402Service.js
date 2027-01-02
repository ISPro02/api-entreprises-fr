'use strict';

const {
  paymentMiddlewareFromHTTPServer,
  x402HTTPResourceServer,
  x402ResourceServer,
} = require('@x402/express');
const { ExactEvmScheme } = require('@x402/evm/exact/server');
const { LIMITS } = require('../config/constants');
const { decimalToAtomicUnits } = require('../utils/validators');
const { createFacilitatorClient } = require('../payments/x402/cdpFacilitator');

/**
 * Extrait le triplet d'identification EIP-3009 (payer, nonce) d'un payload x402.
 */
function extractEvmAuthorization(paymentPayload) {
  const auth = paymentPayload?.payload?.authorization;
  if (!auth || typeof auth !== 'object') return null;
  if (!auth.from || !auth.nonce) return null;
  return {
    payerAddress: auth.from,
    payToAddress: auth.to || null,
    amountAtomic: auth.value || null,
    nonce: auth.nonce,
  };
}

/**
 * Construit le middleware Express x402 v2 protégeant `GET /api/company` avec :
 *   - Facilitateur Coinbase CDP sur Base Mainnet (ou mock en tests).
 *   - Prix exact en unités atomiques USDC natif Base (sans erreur flottante).
 *   - URL ressource canonique basée sur PUBLIC_BASE_URL (pas de Host Header Injection).
 *   - Contournement propre si `req.auth` est présent (paiement via crédits Stripe).
 *   - Hooks de sécurité anti-replay (`onBeforeSettle`, `onAfterSettle`, `onSettleFailure`).
 *
 * @param {object} deps
 * @param {object} deps.config
 * @param {import('../payments/x402/settlementGuard').SettlementGuard} deps.settlementGuard
 * @param {object} [deps.facilitatorClientOverride]
 * @param {boolean} [deps.syncFacilitatorOnStart]
 * @param {import('pino').Logger} [deps.logger]
 */
function createX402CompanyMiddleware({
  config,
  settlementGuard,
  facilitatorClientOverride = null,
  syncFacilitatorOnStart = true,
  logger = null,
}) {
  if (!config.X402_PAY_TO) {
    // Si aucun wallet x402 n'est configuré (dev local sans x402), on renvoie 402 propre
    return (req, res, next) => {
      if (req.auth) return next();
      return res.status(402).json({
        error: {
          code: 'PAYMENT_REQUIRED',
          message: 'Paiement x402 non configuré sur cette instance. Utilisez une clé API avec crédits.',
          request_id: req.id || null,
        },
      });
    };
  }

  const facilitatorClient = createFacilitatorClient(config, { facilitatorClientOverride });
  if (!facilitatorClient) {
    return (req, res, next) => {
      if (req.auth) return next();
      return res.status(503).json({
        error: {
          code: 'FACILITATOR_UNAVAILABLE',
          message: 'Facilitateur de paiement Coinbase CDP non configuré.',
          request_id: req.id || null,
        },
      });
    };
  }

  const network = config.networkConfig;
  const amountAtomic = decimalToAtomicUnits(config.PRICE_USDC, network.usdcDecimals).toString();
  const canonicalResourceUrl = `${config.PUBLIC_BASE_URL}/api/company`;

  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    network.caip2,
    new ExactEvmScheme()
  );

  // Hook anti-replay avant règlement effectif
  resourceServer.onBeforeSettle(async (context) => {
    const auth = extractEvmAuthorization(context.paymentPayload);
    if (!auth) return { abort: true, reason: 'Missing EVM authorization' };

    const claim = await settlementGuard.claim({
      network: context.requirements.network,
      payerAddress: auth.payerAddress,
      payToAddress: context.requirements.payTo,
      assetAddress: context.requirements.asset,
      amountAtomic: auth.amountAtomic || context.requirements.amount,
      nonce: auth.nonce,
      endpoint: '/api/company',
      requestId: null,
    });

    if (!claim.allowed) {
      return {
        abort: true,
        reason: `Paiement déjà traité ou en cours (${claim.reason}).`,
      };
    }
  });

  // Journalisation du règlement réussi
  resourceServer.onAfterSettle(async (context) => {
    const auth = extractEvmAuthorization(context.paymentPayload);
    if (!auth) return;

    const txHash = context.result?.transaction || null;
    const recorded = await settlementGuard
      .recordSettled({
        network: context.requirements.network,
        payerAddress: auth.payerAddress,
        payToAddress: context.requirements.payTo,
        assetAddress: context.requirements.asset,
        amountAtomic: auth.amountAtomic || context.requirements.amount,
        nonce: auth.nonce,
        txHash,
        endpoint: '/api/company',
        requestId: null,
      })
      .catch((err) => {
        if (logger) {
          logger.error({ err: { message: err.message }, txHash }, 'Échec persistance règlement x402');
        }
      });

    if (!recorded) return;
    if (logger) {
      logger.info(
        {
          network: context.requirements.network,
          payer: auth.payerAddress,
          amountAtomic: auth.amountAtomic || context.requirements.amount,
          txHash,
        },
        'Règlement x402 confirmé'
      );
    }
  });

  // Nettoyage du verrou in-flight / trace d'échec
  resourceServer.onSettleFailure(async (context) => {
    const auth = extractEvmAuthorization(context.paymentPayload);
    if (!auth) return;

    await settlementGuard
      .recordFailed({
        network: context.requirements.network,
        payerAddress: auth.payerAddress,
        nonce: auth.nonce,
        errorReason: context.error?.message || 'settlement_failed',
      })
      .catch(() => {});

    if (logger) {
      logger.warn(
        {
          network: context.requirements?.network,
          payer: auth.payerAddress,
          reason: context.error?.message,
        },
        'Échec de règlement x402'
      );
    }
  });

  const routes = {
    'GET /api/company': {
      accepts: [
        {
          scheme: 'exact',
          network: network.caip2,
          payTo: config.X402_PAY_TO,
          price: {
            amount: amountAtomic,
            asset: network.usdcAddress,
            extra: {
              name: network.eip712Domain.name,
              version: network.eip712Domain.version,
            },
          },
          maxTimeoutSeconds: LIMITS.MAX_X402_TIMEOUT_SECONDS,
        },
      ],
      resource: canonicalResourceUrl,
      description:
        "Données publiques officielles d'une entreprise française (INSEE/SIRENE, INPI/RNE).",
      mimeType: 'application/json',
    },
  };

  const httpServer = new x402HTTPResourceServer(resourceServer, routes);
  const rawMiddleware = paymentMiddlewareFromHTTPServer(
    httpServer,
    undefined,
    undefined,
    syncFacilitatorOnStart
  );

  // Wrapper express : ignore x402 si le client est authentifié par clé API (parcours crédits Stripe)
  return (req, res, next) => {
    if (req.auth) {
      return next();
    }
    return rawMiddleware(req, res, next);
  };
}

module.exports = {
  createX402CompanyMiddleware,
  extractEvmAuthorization,
};
