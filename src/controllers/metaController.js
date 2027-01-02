'use strict';

const { DATA_SOURCE_NOTICE } = require('../config/constants');

/**
 * Contrôleurs de métadonnées publiques et de grille tarifaire (gratuits).
 */
function createMetaControllers({ config, pricingCatalog }) {
  function root(_req, res) {
    if (config.isBusiness) {
      return res.json({
        name: 'API Entreprises France', version: '2.0.0', edition: 'business',
        authentication: 'company:read', disclaimer: DATA_SOURCE_NOTICE,
        endpoints: ['GET /api/companies/search', 'GET /api/company'],
      });
    }
    res.status(200).json({
      name: 'API Entreprises France',
      version: '2.0.0',
      description:
        "API commerciale permettant aux développeurs et agents IA de consulter les données publiques officielles des entreprises françaises (SIREN, SIRET, statut, adresse, dirigeants, TVA théorique). Monétisation hybride par crédits Stripe Checkout et micro-paiements x402 (USDC natif sur Base via Coinbase CDP).",
      disclaimer: DATA_SOURCE_NOTICE,
      pricing_url: '/api/pricing',
      endpoints: {
        free: {
          'GET /': "Métadonnées générales de l'API",
          'GET /health': 'Sonde de vivacité (liveness)',
          'GET /ready': 'Sonde de disponibilité (readiness)',
          'GET /api/pricing': 'Tarification dynamique x402 et packs de crédits Stripe',
          'GET /api/companies/search?q=...':
            'Aperçu gratuit pour désambiguïser un nom et récupérer le SIREN/SIRET exact',
        },
        paid_dual_auth: {
          'GET /api/company?q=SIREN_SIRET_OU_NOM': {
            description: 'Fiche entreprise détaillée (avec détection explicite des résultats ambigus)',
            options: [
              `Clé API (crédits prépayés via Stripe) : ${pricingCatalog.credits.costPerCompanyLookup} crédit / requête`,
              `x402 (${pricingCatalog.x402.networkCaip2}) : ${pricingCatalog.x402.priceUsdc} USDC / requête`,
            ],
          },
        },
        authenticated_account: {
          'POST /api/stripe/checkout': 'Crée une session Stripe Checkout hébergée (clé API requise)',
          'GET /api/account/credits': 'Consulte le solde de crédits du compte (clé API requise)',
          'GET /api/account/transactions':
            "Consulte l'historique des transactions et le ledger (clé API requise)",
        },
        webhooks: {
          'POST /api/stripe/webhook': 'Webhook Stripe signé cryptographiquement (corps HTTP brut)',
        },
      },
      network: config.networkConfig.id,
      network_caip2: config.networkConfig.caip2,
    });
  }

  function pricing(_req, res) {
    res.status(200).json({
      pricing: pricingCatalog,
      disclaimer: DATA_SOURCE_NOTICE,
    });
  }

  return { root, pricing };
}

module.exports = {
  createMetaControllers,
};
