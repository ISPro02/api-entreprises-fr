'use strict';

/**
 * Constantes officielles des réseaux Base et du token USDC natif.
 * Vérifiées sur la documentation officielle Circle / Base / x402 :
 * - Base Mainnet : chainId 8453, CAIP-2 eip155:8453
 * - Base Sepolia : chainId 84532, CAIP-2 eip155:84532
 */
const NETWORKS = Object.freeze({
  BASE_MAINNET: {
    id: 'base',
    caip2: 'eip155:8453',
    chainId: 8453,
    isTestnet: false,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    usdcDecimals: 6,
    eip712Domain: Object.freeze({
      name: 'USD Coin',
      version: '2',
    }),
  },
  BASE_SEPOLIA: {
    id: 'base-sepolia',
    caip2: 'eip155:84532',
    chainId: 84532,
    isTestnet: true,
    usdcAddress: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    usdcDecimals: 6,
    eip712Domain: Object.freeze({
      name: 'USDC',
      version: '2',
    }),
  },
});

const NETWORK_BY_ID = Object.freeze({
  base: NETWORKS.BASE_MAINNET,
  'base-sepolia': NETWORKS.BASE_SEPOLIA,
  'eip155:8453': NETWORKS.BASE_MAINNET,
  'eip155:84532': NETWORKS.BASE_SEPOLIA,
});

const CDP_FACILITATOR_BASE_URL = 'https://api.cdp.coinbase.com/platform/v2/x402';

const FRENCH_GOV_API_BASE_URL = 'https://recherche-entreprises.api.gouv.fr';

const LIMITS = Object.freeze({
  MAX_QUERY_LENGTH: 120,
  MIN_QUERY_LENGTH: 2,
  MAX_UPSTREAM_RESPONSE_BYTES: 2 * 1024 * 1024, // 2 Mo
  DEFAULT_UPSTREAM_TIMEOUT_MS: 10_000,
  DEFAULT_FACILITATOR_TIMEOUT_MS: 15_000,
  DEFAULT_MCP_TIMEOUT_MS: 15_000,
  MAX_SEARCH_RESULTS: 10,
  DEFAULT_DISAMBIGUATION_RESULTS: 5,
  MAX_X402_TIMEOUT_SECONDS: 300,
  MAX_DIRIGEANTS_RETURNED: 50,
  DEFAULT_API_KEY_PREFIX_LIVE: 'ak_live_',
  DEFAULT_API_KEY_PREFIX_TEST: 'ak_test_',
});

const DATA_SOURCE_NOTICE =
  "Données issues des registres publics officiels français (INSEE/SIRENE, INPI/RNE via recherche-entreprises.api.gouv.fr) sous Licence Ouverte Etalab 2.0. Ce service ne délivre pas de certification juridique ni d'extrait Kbis officiel.";

module.exports = {
  NETWORKS,
  NETWORK_BY_ID,
  CDP_FACILITATOR_BASE_URL,
  FRENCH_GOV_API_BASE_URL,
  LIMITS,
  DATA_SOURCE_NOTICE,
};
