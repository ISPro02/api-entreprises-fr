'use strict';

const { HTTPFacilitatorClient } = require('@x402/core/server');
const { generateJwt } = require('@coinbase/cdp-sdk/auth');
const { CDP_FACILITATOR_BASE_URL, LIMITS } = require('../../config/constants');
const { isSafeHttpUrl } = require('../../utils/validators');

const TESTNET_DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator';

/**
 * Résout l'hôte et les chemins d'opérations pour la signature JWT Coinbase CDP.
 * Reproduit exactement le protocole d'authentification officiel de `@coinbase/cdp-sdk/x402`
 * tout en évitant le chargement de dépendances Solana optionnelles.
 */
function resolveFacilitatorEndpoints(baseUrl) {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/$/, '');
  return {
    url: baseUrl.replace(/\/$/, ''),
    host: parsed.host,
    paths: {
      verify: `${basePath}/verify`,
      settle: `${basePath}/settle`,
      supported: `${basePath}/supported`,
    },
  };
}

/**
 * Génère les en-têtes d'authentification JWT signés pour une opération CDP.
 */
function createCdpAuthHeaders({ apiKeyId, apiKeySecret }, host, paths) {
  const buildHeader = async (requestPath, requestMethod) => {
    const jwt = await generateJwt({
      apiKeyId,
      apiKeySecret,
      requestMethod,
      requestHost: host,
      requestPath,
    });
    return {
      Authorization: `Bearer ${jwt}`,
      'Correlation-Context': 'sdkLanguage=javascript,source=api-entreprises-fr',
    };
  };

  return async () => {
    const [verify, settle, supported] = await Promise.all([
      buildHeader(paths.verify, 'POST'),
      buildHeader(paths.settle, 'POST'),
      buildHeader(paths.supported, 'GET'),
    ]);
    return { verify, settle, supported };
  };
}

/**
 * Crée un client facilitateur x402 v2 sécurisé :
 * - En production / Base Mainnet : impose Coinbase CDP avec JWT + HTTPS strict.
 * - Refuse catégoriquement x402.org/facilitator sur Base Mainnet.
 * - En testnet Base Sepolia sans clés CDP : utilise le facilitateur de test explicitement.
 * - Timeout HTTP natif configuré (`timeoutMs`).
 *
 * @param {object} config
 * @param {object} [options]
 * @param {object} [options.facilitatorClientOverride] - Pour tests automatisés uniquement
 * @returns {HTTPFacilitatorClient|null}
 */
function createFacilitatorClient(config, options = {}) {
  if (options.facilitatorClientOverride) {
    return options.facilitatorClientOverride;
  }

  const isMainnet = !config.networkConfig.isTestnet;
  const timeoutMs = config.FACILITATOR_TIMEOUT_MS || LIMITS.DEFAULT_FACILITATOR_TIMEOUT_MS;
  const hasCdpCredentials = Boolean(config.CDP_API_KEY_ID && config.CDP_API_KEY_SECRET);

  if (isMainnet) {
    const targetUrl = config.CDP_FACILITATOR_URL || CDP_FACILITATOR_BASE_URL;
    if (targetUrl.toLowerCase().includes('x402.org/facilitator')) {
      throw new Error(
        'Sécurité : le facilitateur public de test x402.org/facilitator est interdit sur Base Mainnet.'
      );
    }
    if (!isSafeHttpUrl(targetUrl, false)) {
      throw new Error('CDP_FACILITATOR_URL doit être une URL HTTPS valide.');
    }
    if (!hasCdpCredentials) {
      if (config.isProduction) {
        throw new Error(
          'CDP_API_KEY_ID et CDP_API_KEY_SECRET sont obligatoires sur Base Mainnet en production.'
        );
      }
      return null;
    }

    const { url, host, paths } = resolveFacilitatorEndpoints(targetUrl);
    return new HTTPFacilitatorClient({
      url,
      timeoutMs,
      createAuthHeaders: createCdpAuthHeaders(
        {
          apiKeyId: config.CDP_API_KEY_ID,
          apiKeySecret: config.CDP_API_KEY_SECRET,
        },
        host,
        paths
      ),
    });
  }

  // Réseau testnet (Base Sepolia)
  if (hasCdpCredentials) {
    const { url, host, paths } = resolveFacilitatorEndpoints(
      config.CDP_FACILITATOR_URL || CDP_FACILITATOR_BASE_URL
    );
    return new HTTPFacilitatorClient({
      url,
      timeoutMs,
      createAuthHeaders: createCdpAuthHeaders(
        {
          apiKeyId: config.CDP_API_KEY_ID,
          apiKeySecret: config.CDP_API_KEY_SECRET,
        },
        host,
        paths
      ),
    });
  }

  return new HTTPFacilitatorClient({
    url: TESTNET_DEFAULT_FACILITATOR_URL,
    timeoutMs,
  });
}

module.exports = {
  createFacilitatorClient,
  resolveFacilitatorEndpoints,
  createCdpAuthHeaders,
  TESTNET_DEFAULT_FACILITATOR_URL,
};
