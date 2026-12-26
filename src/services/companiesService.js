'use strict';

const { LRUCache } = require('lru-cache');
const { LIMITS, DATA_SOURCE_NOTICE } = require('../config/constants');
const { classifyCompanyQuery, isValidLuhn } = require('../utils/validators');
const { resolveCompanyVat } = require('../utils/vat');
const { BadRequestError, NotFoundError } = require('../utils/errors');

/**
 * Interprète strictement le code administratif INSEE sans jamais assimiler
 * un code inconnu/null à une entreprise fermée.
 *
 * @param {string|null|undefined} code
 * @returns {'Actif' | 'Fermé' | 'Inconnu'}
 */
function mapAdministrativeStatus(code) {
  if (code === 'A') return 'Actif';
  if (code === 'C') return 'Fermé';
  return 'Inconnu';
}

// Apply upstream restrictions even if a provider returns populated fields.
// This also covers partially disseminated units and individual establishment flags.
function restricted(record) {
  return [record?.statut_diffusion, record?.statut_diffusion_etablissement,
    record?.statutDiffusionEtablissement, record?.statutDiffusionUniteLegale]
    .some((value) => ['N', 'P'].includes(String(value).trim().toUpperCase()));
}

/**
 * Formate l'adresse complète du siège social en préservant null si absente.
 * @param {object|null|undefined} siege
 * @returns {string|null}
 */
function formatAddress(siege) {
  if (!siege || restricted(siege)) return null;
  if (typeof siege.adresse === 'string' && siege.adresse.trim()) {
    return siege.adresse.trim();
  }
  const parts = [
    siege.numero_voie,
    siege.type_voie,
    siege.nom_voie,
    siege.code_postal,
    siege.libelle_commune,
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * Formate la liste des dirigeants en respectant la confidentialité et en bornant
 * le volume renvoyé.
 *
 * @param {Array<object>|null|undefined} dirigeants
 * @param {string|null|undefined} statutDiffusion
 * @returns {Array<object>}
 */
function formatOfficers(dirigeants, statutDiffusion) {
  if (restricted({ statut_diffusion: statutDiffusion })) return [];
  if (!Array.isArray(dirigeants) || dirigeants.length === 0) return [];

  return dirigeants.slice(0, LIMITS.MAX_DIRIGEANTS_RETURNED).map((d) => {
    const isLegalEntity = d.type_dirigeant === 'personne morale' || (!d.nom && Boolean(d.denomination));

    if (isLegalEntity) {
      return {
        type: 'personne morale',
        denomination: d.denomination || null,
        siren: d.siren || null,
        qualite: d.qualite || null,
      };
    }

    return {
      type: 'personne physique',
      nom: d.nom || null,
      prenoms: d.prenoms || null,
      qualite: d.qualite || null,
      annee_de_naissance: d.annee_de_naissance || null,
      nationalite: d.nationalite || null,
    };
  });
}

/**
 * Formate une fiche d'entreprise complète de façon cohérente et transparente.
 *
 * @param {object} company - Enregistrement brut de l'API gouvernementale
 * @param {object} [meta]
 * @returns {object}
 */
function formatCompanyRecord(company, meta = {}) {
  const vat = resolveCompanyVat(company);
  const siege = company.siege || null;
  const hide = restricted(company);
  const hideLocation = hide || restricted(siege);
  const totalDirigeants = !hide && Array.isArray(company.dirigeants) ? company.dirigeants.length : 0;
  const dirigeants = hide ? [] : formatOfficers(company.dirigeants, company.statut_diffusion);

  return {
    nom_complet: hide ? null : company.nom_complet || company.nom_raison_sociale || null,
    nom_raison_sociale: hide ? null : company.nom_raison_sociale || null,
    sigle: hide ? null : company.sigle || null,
    siren: company.siren || null,
    siret_siege: siege?.siret || null,
    statut: mapAdministrativeStatus(company.etat_administratif),
    etat_administratif_code: company.etat_administratif || null,
    statut_siege: siege ? mapAdministrativeStatus(siege.etat_administratif) : 'Inconnu',
    date_creation: company.date_creation || null,
    date_mise_a_jour: company.date_mise_a_jour || null,
    date_fermeture: company.date_fermeture || null,
    activite_principale: company.activite_principale || null,
    nature_juridique: company.nature_juridique || null,
    adresse: hideLocation ? null : formatAddress(siege),
    code_postal: hideLocation ? null : siege?.code_postal || null,
    commune: hideLocation ? null : siege?.libelle_commune || null,
    dirigeants,
    dirigeants_tronques: totalDirigeants > LIMITS.MAX_DIRIGEANTS_RETURNED,
    numero_tva_intracommunautaire: vat.value,
    numero_tva_source: vat.source,
    tva_vies_verifie: vat.vies_verified,
    statut_diffusion: company.statut_diffusion || null,
    ...(meta.etablissementMatch
      ? {
          etablissement_recherche: {
            siret: meta.etablissementMatch.siret || null,
            est_siege: Boolean(meta.etablissementMatch.est_siege),
            statut: mapAdministrativeStatus(meta.etablissementMatch.etat_administratif),
            etat_administratif_code: meta.etablissementMatch.etat_administratif || null,
            adresse: hide || (hideLocation && siege?.siret === meta.etablissementMatch.siret)
              ? null : formatAddress(meta.etablissementMatch),
            activite_principale: meta.etablissementMatch.activite_principale || null,
          },
        }
      : {}),
  };
}

/**
 * Formate un résumé léger utilisé pour la désambiguïsation / aperçu gratuit.
 */
function formatCompanySummary(company) {
  const siege = company.siege || null;
  const hide = restricted(company);
  const hideLocation = hide || restricted(siege);
  return {
    nom_complet: hide ? null : company.nom_complet || company.nom_raison_sociale || null,
    siren: company.siren || null,
    siret_siege: siege?.siret || null,
    date_mise_a_jour: company.date_mise_a_jour || null,
    statut: mapAdministrativeStatus(company.etat_administratif),
    code_postal: hideLocation ? null : siege?.code_postal || null,
    commune: hideLocation ? null : siege?.libelle_commune || null,
    activite_principale: company.activite_principale || null,
  };
}

/**
 * Extrait strictement l'établissement correspondant au SIRET recherché.
 * Ne compare jamais un SIRET complet à un SIREN.
 */
function findExactSiretMatch(results, siret) {
  const expectedSiren = siret.slice(0, 9);
  for (const company of results) {
    if (company.siren !== expectedSiren) continue;
    if (company.siege && company.siege.siret === siret) {
      return { company, etablissementMatch: company.siege };
    }
    if (Array.isArray(company.matching_etablissements)) {
      const matched = company.matching_etablissements.find((e) => e.siret === siret);
      if (matched) {
        return { company, etablissementMatch: matched };
      }
    }
  }
  return null;
}

/**
 * Service métier de consultation des entreprises françaises avec cache LRU configurable
 * et détection explicite d'ambiguïté.
 */
class CompaniesService {
  /**
   * @param {object} deps
   * @param {import('../providers/inseeProvider').InseeProvider} deps.inseeProvider
   * @param {object} [deps.cacheOptions]
   */
  constructor({ inseeProvider, cacheOptions = {} }) {
    this.inseeProvider = inseeProvider;
    this.cacheTtlMs = cacheOptions.ttlMs ?? 6 * 60 * 60 * 1000;
    this.negativeCacheTtlMs = cacheOptions.negativeTtlMs ?? 10 * 60 * 1000;

    this.cache = new LRUCache({
      max: cacheOptions.maxItems ?? 2000,
      ttl: this.cacheTtlMs > 0 ? this.cacheTtlMs : 1,
    });
  }

  _getCached(key) {
    if (this.cacheTtlMs <= 0) return null;
    const hit = this.cache.get(key);
    return hit === undefined ? null : hit;
  }

  _setCached(key, value, isNegative = false) {
    const ttl = isNegative ? this.negativeCacheTtlMs : this.cacheTtlMs;
    if (ttl <= 0) return;
    this.cache.set(key, value, { ttl });
  }

  /**
   * Consulte une entreprise par SIREN (9 chiffres), SIRET (14 chiffres) ou dénomination.
   * Ne sélectionne JAMAIS aveuglément un résultat si la recherche est ambiguë :
   * retourne explicitement `ambiguous`, `total_results` et des `candidates` sommaires.
   *
   * @param {string} rawQuery
   * @returns {Promise<{ payload: object, cacheHit: boolean, queryType: string }>}
   */
  async lookupCompany(rawQuery) {
    const classified = classifyCompanyQuery(rawQuery);

    if (classified.type === 'siren' && !classified.validChecksum) {
      throw new BadRequestError(
        `Le numéro SIREN '${classified.value}' est invalide (somme de contrôle de Luhn incorrecte).`,
        { field: 'q', queryType: 'siren' }
      );
    }

    if (classified.type === 'siret' && !classified.validChecksum) {
      throw new BadRequestError(
        `Le numéro SIRET '${classified.value}' est invalide (somme de contrôle incorrecte).`,
        { field: 'q', queryType: 'siret' }
      );
    }

    const cacheKey = `lookup:${classified.type}:${classified.value.toLowerCase()}`;
    const cached = this._getCached(cacheKey);
    if (cached) {
      if (cached.notFound) {
        throw new NotFoundError(cached.message, { queryType: classified.type });
      }
      return { payload: cached.payload, cacheHit: true, queryType: classified.type };
    }

    const perPage = classified.type === 'text' ? LIMITS.DEFAULT_DISAMBIGUATION_RESULTS : 5;
    const upstream = await this.inseeProvider.search(classified.value, { perPage });

    if (upstream.results.length === 0) {
      const msg = `Aucune entreprise trouvée dans les registres publics pour '${classified.value}'.`;
      this._setCached(cacheKey, { notFound: true, message: msg }, true);
      throw new NotFoundError(msg, { queryType: classified.type });
    }

    // 1. Recherche exacte par SIREN (9 chiffres)
    if (classified.type === 'siren') {
      const exactCompany = upstream.results.find((c) => c.siren === classified.value);
      if (!exactCompany) {
        const msg = `Aucune entreprise trouvée avec le SIREN exact '${classified.value}'.`;
        this._setCached(cacheKey, { notFound: true, message: msg }, true);
        throw new NotFoundError(msg, { queryType: 'siren' });
      }

      const payload = {
        ...formatCompanyRecord(exactCompany),
        meta: {
          query_type: 'siren',
          exact_match: true,
          ambiguous: false,
          total_results: 1,
          source: 'recherche-entreprises.api.gouv.fr',
          disclaimer: DATA_SOURCE_NOTICE,
          retrieved_at: new Date().toISOString(),
        },
      };
      this._setCached(cacheKey, { payload }, false);
      return { payload, cacheHit: false, queryType: 'siren' };
    }

    // 2. Recherche exacte par SIRET (14 chiffres) — jamais comparé à un SIREN seul
    if (classified.type === 'siret') {
      const match = findExactSiretMatch(upstream.results, classified.value);
      if (!match) {
        const msg = `Aucun établissement trouvé avec le SIRET exact '${classified.value}'.`;
        this._setCached(cacheKey, { notFound: true, message: msg }, true);
        throw new NotFoundError(msg, { queryType: 'siret' });
      }

      const payload = {
        ...formatCompanyRecord(match.company, { etablissementMatch: match.etablissementMatch }),
        meta: {
          query_type: 'siret',
          exact_match: true,
          ambiguous: false,
          total_results: 1,
          source: 'recherche-entreprises.api.gouv.fr',
          disclaimer: DATA_SOURCE_NOTICE,
          retrieved_at: new Date().toISOString(),
        },
      };
      this._setCached(cacheKey, { payload }, false);
      return { payload, cacheHit: false, queryType: 'siret' };
    }

    // 3. Recherche textuelle par dénomination : gestion explicite de l'ambiguïté
    const normalizedSearch = classified.value.toLowerCase();
    const exactNameMatches = upstream.results.filter((c) => {
      if (restricted(c)) return false;
      const nc = (c.nom_complet || '').toLowerCase();
      const rs = (c.nom_raison_sociale || '').toLowerCase();
      return nc === normalizedSearch || rs === normalizedSearch;
    });

    const isExactUnique =
      exactNameMatches.length === 1 || (upstream.totalResults === 1 && upstream.results.length === 1);

    if (isExactUnique) {
      const chosen = exactNameMatches.length === 1 ? exactNameMatches[0] : upstream.results[0];
      const payload = {
        ...formatCompanyRecord(chosen),
        meta: {
          query_type: 'text',
          exact_match: exactNameMatches.length === 1,
          ambiguous: false,
          total_results: upstream.totalResults,
          source: 'recherche-entreprises.api.gouv.fr',
          disclaimer: DATA_SOURCE_NOTICE,
          retrieved_at: new Date().toISOString(),
        },
      };
      this._setCached(cacheKey, { payload }, false);
      return { payload, cacheHit: false, queryType: 'text' };
    }

    // Résultats multiples/ambigus : NE PAS retourner arbitrairement le 1er comme certifié unique
    const candidates = upstream.results.map(formatCompanySummary);
    const payload = {
      status: 'AMBIGUOUS_RESULTS',
      message: `Plusieurs entreprises (${upstream.totalResults}) correspondent à '${classified.value}'. Veuillez relancer avec un numéro SIREN (9 chiffres) ou SIRET (14 chiffres) précis.`,
      total_results: upstream.totalResults,
      candidates,
      meta: {
        query_type: 'text',
        exact_match: false,
        ambiguous: true,
        total_results: upstream.totalResults,
        source: 'recherche-entreprises.api.gouv.fr',
        disclaimer: DATA_SOURCE_NOTICE,
        retrieved_at: new Date().toISOString(),
      },
    };
    this._setCached(cacheKey, { payload }, false);
    return { payload, cacheHit: false, queryType: 'text' };
  }

  /**
   * Aperçu de recherche gratuit permettant aux utilisateurs / agents IA de
   * désambiguïser un nom et d'obtenir le SIREN exact avant une consultation payante.
   */
  async searchPreview(rawQuery, limit = LIMITS.DEFAULT_DISAMBIGUATION_RESULTS) {
    const classified = classifyCompanyQuery(rawQuery);
    const boundedLimit = Math.min(Math.max(Number(limit) || 5, 1), LIMITS.MAX_SEARCH_RESULTS);
    const cacheKey = `preview:${classified.type}:${classified.value.toLowerCase()}:${boundedLimit}`;

    const cached = this._getCached(cacheKey);
    if (cached) {
      return { payload: cached.payload, cacheHit: true, queryType: classified.type };
    }

    const upstream = await this.inseeProvider.search(classified.value, { perPage: boundedLimit });
    const payload = {
      query: classified.value,
      query_type: classified.type,
      retrieved_at: new Date().toISOString(),
      checksum_valid: classified.validChecksum,
      total_results: upstream.totalResults,
      results: upstream.results.slice(0, boundedLimit).map(formatCompanySummary),
      source: 'recherche-entreprises.api.gouv.fr',
      disclaimer: DATA_SOURCE_NOTICE,
    };

    this._setCached(cacheKey, { payload }, upstream.results.length === 0);
    return { payload, cacheHit: false, queryType: classified.type };
  }
}

module.exports = {
  CompaniesService,
  mapAdministrativeStatus,
  formatAddress,
  formatOfficers,
  formatCompanyRecord,
  formatCompanySummary,
  findExactSiretMatch,
  isValidLuhn,
};
