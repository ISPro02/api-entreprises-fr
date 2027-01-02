'use strict';

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { NETWORK_BY_ID, LIMITS, DATA_SOURCE_NOTICE } = require('../config/constants');
const { createLogger } = require('../config/logger');
const { verifyFrenchCompanyInputSchema } = require('../validators/mcpSchemas');
const { X402PaymentPolicy } = require('../payments/x402/policy');
const {
  isSafeHttpUrl,
  isValidEvmAddress,
  decimalToAtomicUnits,
  atomicUnitsToDecimal,
} = require('../utils/validators');
const { fetchWithTimeout, readJsonWithLimit } = require('../utils/http');
const { chargeLocalBudget } = require('./localBudget');
const { businessMode, resolveFiles } = require('../config/business');
const { PaymentPolicyError } = require('../utils/errors');

/**
 * Construit la configuration MCP à partir de l'environnement sans jamais charger
 * de `.env` arbitraire depuis process.cwd() et sans fallback dangereux sur PRIVATE_KEY.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
function loadMcpConfig(env = process.env) {
  const isBusiness = businessMode(env);
  if (isBusiness) {
    env = resolveFiles(env, ['API_KEY']);
    if (!env.API_KEY?.trim()) throw new Error('Business requires API_KEY or API_KEY_FILE.');
  }
  const allowHttpLocalhost = env.MCP_ALLOW_HTTP_LOCALHOST === 'true';
  const apiBaseUrl = (env.API_BASE_URL || '').trim().replace(/\/+$/, '');

  // Never send keys or signed headers to an implicit or retired deployment.
  if (!isSafeHttpUrl(apiBaseUrl, allowHttpLocalhost)) {
    throw new Error(
      `API_BASE_URL doit utiliser HTTPS. Définissez MCP_ALLOW_HTTP_LOCALHOST=true uniquement en dev local.`
    );
  }

  const endpoint = new URL(apiBaseUrl);
  if (endpoint.username || endpoint.password || /[?#]/.test(apiBaseUrl)) {
    throw new Error('API_BASE_URL ne doit contenir ni identifiants, ni paramètres, ni fragment.');
  }
  const allowedHost = endpoint.hostname.toLowerCase();
  const networkRaw = (env.MCP_ALLOWED_NETWORK || 'eip155:8453').trim();
  const networkConfig = NETWORK_BY_ID[networkRaw];
  if (!networkConfig) {
    throw new Error(`MCP_ALLOWED_NETWORK non supporté : ${networkRaw}`);
  }

  const allowedPayTo = (env.MCP_ALLOWED_PAY_TO || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const addr of allowedPayTo) {
    if (!isValidEvmAddress(addr)) {
      throw new Error(`Adresse invalide dans MCP_ALLOWED_PAY_TO : ${addr}`);
    }
  }

  const maxPerRequestAtomic = decimalToAtomicUnits(env.MCP_MAX_PAYMENT_USDC || '0.15', 6);
  const maxCumulativeAtomic = decimalToAtomicUnits(env.MCP_MAX_CUMULATIVE_USDC || '1.50', 6);
  const maxTimeoutSeconds = Number(env.MCP_MAX_TIMEOUT_SECONDS || LIMITS.MAX_X402_TIMEOUT_SECONDS);
  const timeoutMs = Number(env.MCP_TIMEOUT_MS || LIMITS.DEFAULT_MCP_TIMEOUT_MS);
  for (const [name, value] of [
    ['MCP_MAX_TIMEOUT_SECONDS', maxTimeoutSeconds],
    ['MCP_TIMEOUT_MS', timeoutMs],
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
      throw new Error(`${name} must be a positive integer no greater than 2147483647.`);
    }
  }

  if (maxTimeoutSeconds > LIMITS.MAX_X402_TIMEOUT_SECONDS) {
    throw new Error(`MCP_MAX_TIMEOUT_SECONDS must not exceed ${LIMITS.MAX_X402_TIMEOUT_SECONDS}.`);
  }

  // Aucune signature automatique par défaut sans opt-in EXPLICITE
  const autoPayOptIn = env.MCP_ALLOW_AUTO_PAY === 'true';
  const evmPrivateKey = env.MCP_EVM_PRIVATE_KEY ? env.MCP_EVM_PRIVATE_KEY.trim() : null;
  const autoPayEnabled = Boolean(autoPayOptIn && evmPrivateKey && allowedPayTo.length > 0);

  if (autoPayOptIn && evmPrivateKey && allowedPayTo.length === 0) {
    throw new Error(
      'Sécurité : MCP_ALLOWED_PAY_TO (liste blanche des adresses bénéficiaires) est obligatoire lorsque MCP_ALLOW_AUTO_PAY=true.'
    );
  }

  const apiKey = env.API_KEY ? env.API_KEY.trim() : null;
  const manualPaymentHeader = env.X_PAYMENT ? env.X_PAYMENT.trim() : null;

  if ([apiKey, manualPaymentHeader, autoPayEnabled].filter(Boolean).length > 1) {
    throw new Error('Choisissez un seul mode de paiement MCP.');
  }

  return {
    isBusiness,
    apiBaseUrl,
    allowedHost,
    networkConfig,
    allowedPayTo,
    maxPerRequestAtomic,
    maxCumulativeAtomic,
    maxTimeoutSeconds,
    timeoutMs,
    autoPayOptIn,
    autoPayEnabled,
    // Ne jamais exposer ou logguer la clé privée hors du signer local
    evmPrivateKey: autoPayEnabled ? evmPrivateKey : null,
    apiKey,
    manualPaymentHeader,
  };
}

/**
 * Extrait un challenge x402 v2/v1 depuis une réponse HTTP 402 (header PAYMENT-REQUIRED
 * ou corps JSON) en ne lisant le corps HTTP qu'UNE SEULE fois.
 */
async function parse402Challenge(response) {
  let body;
  try {
    body = await readJsonWithLimit(response, 64 * 1024);
  } catch {
    body = null;
  }

  const headerB64 = response.headers.get('payment-required');
  if (headerB64) {
    try {
      const decoded = JSON.parse(Buffer.from(headerB64, 'base64').toString('utf8'));
      return decoded;
    } catch {
      // Fallback sur le body JSON si header illisible
    }
  }

  return body;
}

/**
 * Décode l'en-tête de reçu de règlement (PAYMENT-RESPONSE ou X-PAYMENT-RESPONSE).
 */
function parsePaymentReceipt(response) {
  const raw = response.headers.get('payment-response') || response.headers.get('x-payment-response');
  if (!raw) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    return {
      success: typeof decoded.success === 'boolean' ? decoded.success : null,
      transaction: typeof decoded.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(decoded.transaction) ? decoded.transaction : null,
      network: typeof decoded.network === 'string' && ['eip155:8453', 'eip155:84532', 'base', 'base-sepolia'].includes(decoded.network) ? decoded.network : null,
      payer: typeof decoded.payer === 'string' && isValidEvmAddress(decoded.payer) ? decoded.payer : null,
    };
  } catch {
    return null;
  }
}

/**
 * Construit un signataire x402 v2 local à partir d'une clé privée dédiée (hot wallet).
 * La clé ne quitte jamais ce processus et n'est jamais transmise au modèle IA.
 */
function createDefaultPaymentSigner(privateKey, networkConfig, limit) {
  const { x402Client, x402HTTPClient } = require('@x402/core/client');
  const { registerExactEvmScheme } = require('@x402/evm/exact/client');
  const { privateKeyToAccount } = require('viem/accounts');

  const account = privateKeyToAccount(privateKey);
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: account, networks: [networkConfig.caip2] });
  const httpClient = new x402HTTPClient(client);

  return {
    async signPayment(challenge, requirement, amount) {
      // Do not forward server-supplied extension declarations to the signer.
      const paymentPayload = await httpClient.createPaymentPayload({
        x402Version: challenge.x402Version, resource: challenge.resource, accepts: [requirement],
      });
      const authorization = paymentPayload.payload?.authorization;
      if (paymentPayload.x402Version !== challenge.x402Version ||
          !authorization || typeof authorization.value !== 'string' ||
          !/^\d+$/.test(authorization.value) || BigInt(authorization.value) !== amount ||
          !isValidEvmAddress(authorization.from) || authorization.from.toLowerCase() !== account.address.toLowerCase() ||
          !isValidEvmAddress(authorization.to) || authorization.to.toLowerCase() !== requirement.payTo.toLowerCase() ||
          Object.keys(paymentPayload.extensions || {}).length !== 0) {
        throw new PaymentPolicyError('Signed authorization does not match the reserved budget.');
      }
      const headers = httpClient.encodePaymentSignatureHeader(paymentPayload);
      // Commit before releasing a usable authorization to the HTTP caller.
      chargeLocalBudget({ payer: account.address, chainId: networkConfig.chainId, amount, limit });
      return headers;
    },
    networkCaip2: networkConfig.caip2,
  };
}

/**
 * Fabrique un serveur MCP complet et injectable (testable sans Stdio ni réseau).
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {object} [options.config]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {object} [options.signerOverride] - Pour tests unitaires/sécurité uniquement
 * @param {import('pino').Logger} [options.logger]
 */
function createMcpServerInstance(options = {}) {
  const mcpConfig = options.config || loadMcpConfig(options.env || process.env);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger =
    options.logger || createLogger({ level: 'info', destinationStderr: true });

  const policy =
    mcpConfig.allowedPayTo.length > 0
      ? new X402PaymentPolicy({
          allowedNetwork: mcpConfig.networkConfig.caip2,
          allowedPayTo: mcpConfig.allowedPayTo,
          maxPerRequestAtomic: mcpConfig.maxPerRequestAtomic,
          maxCumulativeAtomic: mcpConfig.maxCumulativeAtomic,
          maxTimeoutSeconds: mcpConfig.maxTimeoutSeconds,
          allowedHosts: [mcpConfig.allowedHost],
        })
      : null;

  const signer =
    options.signerOverride ||
    (mcpConfig.autoPayEnabled
      ? createDefaultPaymentSigner(mcpConfig.evmPrivateKey, mcpConfig.networkConfig, mcpConfig.maxCumulativeAtomic)
      : null);

  const server = new McpServer({
    name: 'mcp-entreprises-fr',
    version: '2.0.0',
    description:
      mcpConfig.isBusiness ? 'French company directory for authenticated Business users.' :
      'Serveur MCP sécurisé pour consulter les données publiques officielles des entreprises françaises (crédits API ou x402 sur Base).',
  });

  // Annotations honnêtes : un outil déclenchant un débit USDC automatique n'est
  // NI read-only NI idempotent financièrement.
  const verifyAnnotations = !mcpConfig.isBusiness && (mcpConfig.autoPayEnabled || mcpConfig.apiKey || mcpConfig.manualPaymentHeader)
    ? {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      }
    : {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      };

  const searchPreviewAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };

  async function searchFrenchCompanies({ query }) {
    try {
      const searchTerm = query.trim();
      const targetUrl = `${mcpConfig.apiBaseUrl}/api/companies/search?q=${encodeURIComponent(searchTerm)}`;

      const response = await fetchWithTimeout(targetUrl, {
        method: 'GET',
        timeoutMs: mcpConfig.timeoutMs,
        fetchImpl,
        headers: {
          ...(mcpConfig.isBusiness ? { 'X-API-Key': mcpConfig.apiKey } : {}),
          Accept: 'application/json',
          'User-Agent': 'mcp-entreprises-fr/2.0.0',
        },
      });

      if (!response.ok) {
        return {
          content: [{ type: 'text', text: `Erreur API HTTP ${response.status}` }],
          isError: true,
        };
      }

      const data = await readJsonWithLimit(response, LIMITS.MAX_UPSTREAM_RESPONSE_BYTES);
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      };
    } catch {
      logger.error({}, 'Erreur search_french_companies');
      return {
        content: [{ type: 'text', text: `Erreur lors de l'aperçu de recherche.` }],
        isError: true,
      };
    }
  }

  async function verifyFrenchCompany({ query }) {
    try {
      const searchTerm = query.trim();
      const targetUrl = `${mcpConfig.apiBaseUrl}/api/company?q=${encodeURIComponent(searchTerm)}`;

      const headers = {
        Accept: 'application/json',
        'User-Agent': 'mcp-entreprises-fr/2.0.0',
      };

      if (mcpConfig.apiKey) {
        headers['X-API-Key'] = mcpConfig.apiKey;
      } else if (mcpConfig.manualPaymentHeader) {
        headers['PAYMENT-SIGNATURE'] = mcpConfig.manualPaymentHeader;
        headers['X-PAYMENT'] = mcpConfig.manualPaymentHeader;
      }

      // 1. Appel initial vers l'API REST
      let response = await fetchWithTimeout(targetUrl, {
        method: 'GET',
        timeoutMs: mcpConfig.timeoutMs,
        fetchImpl,
        headers,
      });

      let challenge = null;
      let autoPaymentError = null;
      let reservation = null;

      if (mcpConfig.isBusiness && response.status === 402) {
        return { isError: true, content: [{ type: 'text', text: 'Unexpected billing response. Check API_BASE_URL.' }] };
      }
      // 2. Si HTTP 402 : lire le challenge UNE SEULE fois
      if (response.status === 402) {
        challenge = await parse402Challenge(response);

        // Signature automatique UNIQUEMENT si opt-in explicite + signer + politique stricte
        if (mcpConfig.autoPayEnabled && signer && policy && challenge) {
          try {
            const validated = policy.validateAndSelect(challenge, targetUrl);
            reservation = policy.reserve(validated.amountAtomic);

            const paymentHeaders = await signer.signPayment(challenge, validated.requirement, validated.amountAtomic);
            const retryHeaders = {
              ...headers,
              ...paymentHeaders,
            };

            // Une autorisation transmise peut être réglée même si la réponse est perdue.
            // Conserver la réservation dès la transmission, sans remboursement optimiste.
            reservation.commit();
            response = await fetchWithTimeout(targetUrl, {
              method: 'GET',
              timeoutMs: mcpConfig.timeoutMs,
              fetchImpl,
              headers: retryHeaders,
            });

            if (!response.ok) {
              // Re-lire le nouveau challenge si encore 402
              if (response.status === 402) {
                challenge = await parse402Challenge(response);
                autoPaymentError = 'Le paiement signé a été refusé par le serveur.';
              }
            }
          } catch (payErr) {
            if (reservation) reservation.rollback();
            autoPaymentError =
              payErr instanceof PaymentPolicyError
                ? {
                    code: payErr.code,
                    message: 'Payment policy rejected the request.',
                  }
                : {
                    code: 'AUTO_PAYMENT_FAILED',
                    message: 'Automatic payment failed.',
                  };
            logger.warn(
              { code: payErr instanceof PaymentPolicyError ? 'PAYMENT_POLICY_VIOLATION' : 'AUTO_PAYMENT_FAILED' },
              'Paiement automatique x402 refusé ou échoué'
            );
          }
        }
      }

      // 3. Réponse 402 : retour propre des instructions de paiement (mode manuel ou refus politique)
      if (response.status === 402) {
        const accept = Array.isArray(challenge?.accepts) ? challenge.accepts[0] || {} : {};
        const rawAmount = accept.amount || accept.maxAmountRequired || null;
        const formattedPrice = rawAmount ? `${atomicUnitsToDecimal(rawAmount, 6)} USDC` : null;

        const paymentNotice = {
          status: autoPaymentError ? 'PAYMENT_REJECTED_OR_BLOCKED' : 'PAYMENT_REQUIRED',
          http_code: 402,
          protocol: 'x402',
          x402_version: challenge?.x402Version || 2,
          message: autoPaymentError
            ? 'Le paiement automatique a été bloqué ou a échoué. Vérifiez le règlement avant toute nouvelle tentative.'
            : 'Un paiement ou une clé API avec crédits est requis pour consulter la fiche complète.',
          ...(autoPaymentError ? { auto_payment_error: autoPaymentError } : {}),
          payment_requirements: {
            price: formattedPrice,
            amount_atomic: rawAmount,
            network: accept.network || null,
            pay_to_address: accept.payTo || null,
            asset_contract: accept.asset || null,
            scheme: accept.scheme || null,
            max_timeout_seconds: accept.maxTimeoutSeconds ?? null,
          },
          configuration_guide: {
            option_credits_stripe:
              "Définissez la variable d'environnement API_KEY avec votre clé API alimentée par crédits Stripe Checkout.",
            option_x402_auto_pay:
              `Pour activer le paiement automatique x402 (non activé par défaut), définissez explicitement MCP_ALLOW_AUTO_PAY=true, MCP_ALLOWED_PAY_TO=<adresse_officielle>, MCP_ALLOWED_NETWORK=${mcpConfig.networkConfig.caip2} et MCP_EVM_PRIVATE_KEY=<cle_hot_wallet_dediee>.`,
            option_x402_manual:
              'Vous pouvez également fournir une autorisation pré-signée à usage unique via X_PAYMENT.',
          },
          disclaimer: DATA_SOURCE_NOTICE,
        };

        return {
          content: [{ type: 'text', text: JSON.stringify(paymentNotice, null, 2) }],
          isError: Boolean(autoPaymentError && autoPaymentError.code === 'PAYMENT_POLICY_VIOLATION'),
        };
      }

      // 4. Gestion propre des autres erreurs HTTP
      if (!response.ok) {
        return {
          content: [{ type: 'text', text: `Erreur API HTTP ${response.status}` }],
          isError: true,
        };
      }

      // 5. Succès : retour des données + reçu de paiement éventuel
      const data = await readJsonWithLimit(response, LIMITS.MAX_UPSTREAM_RESPONSE_BYTES);
      const receipt = mcpConfig.isBusiness ? null : parsePaymentReceipt(response);
      const result = receipt ? { ...data, payment_receipt: receipt } : data;

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch {
      logger.error({}, 'Exception interne MCP verify_french_company');
      return {
        content: [{ type: 'text', text: `Erreur lors de l'exécution de la requête.` }],
        isError: true,
      };
    }
  }

  server.tool(
    'search_french_companies',
    mcpConfig.isBusiness ? 'Search French companies by name, SIREN or SIRET.' :
    "Aperçu GRATUIT pour rechercher des entreprises françaises par nom, SIREN ou SIRET et identifier le bon numéro SIREN avant d'effectuer une consultation complète payante.",
    verifyFrenchCompanyInputSchema,
    searchPreviewAnnotations,
    searchFrenchCompanies
  );

  server.tool(
    'verify_french_company',
    mcpConfig.isBusiness ? 'Read public French company details. This is not a legal certification.' :
    "Consulte les données publiques officielles d'une entreprise française (SIREN, SIRET du siège, statut Actif/Fermé/Inconnu, activité, adresse, dirigeants, TVA théorique). Accès via clé API (crédits Stripe) ou micro-paiement x402 (USDC natif sur Base). Ce service ne constitue pas une certification juridique.",
    verifyFrenchCompanyInputSchema,
    verifyAnnotations,
    verifyFrenchCompany
  );

  return {
    server,
    config: mcpConfig,
    policy,
    verifyFrenchCompany,
    searchFrenchCompanies,
    verifyAnnotations,
    searchPreviewAnnotations,
  };
}

async function startMcpServer() {
  const logger = createLogger({ level: 'info', destinationStderr: true });
  const { server } = createMcpServerInstance({ logger });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('Serveur MCP api-entreprises-fr démarré via Stdio');
}

module.exports = {
  loadMcpConfig,
  parse402Challenge,
  parsePaymentReceipt,
  createMcpServerInstance,
  startMcpServer,
};
