'use strict';

const { FRENCH_GOV_API_BASE_URL, LIMITS } = require('../config/constants');
const { UpstreamError } = require('../utils/errors');
const { fetchWithTimeout, readJsonWithLimit } = require('../utils/http');

/**
 * Client HTTP pour l'API officielle française recherche-entreprises.api.gouv.fr.
 * Applique :
 *   - Timeout strict (AbortSignal.timeout).
 *   - Vérification du Content-Type et plafond de taille JSON (2 Mo).
 *   - Traduction propre des erreurs amont (429 -> 503 avec Retry-After, 5xx -> 502).
 *   - Respect des limites publiques (7 req/s/IP).
 */
class InseeProvider {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl]
   * @param {number} [options.timeoutMs]
   * @param {typeof fetch} [options.fetchImpl]
   */
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || FRENCH_GOV_API_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs || LIMITS.DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.requestsPerSecond = options.requestsPerSecond || 0;
    this.recentRequests = [];
    this.now = options.now || (() => performance.now());
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  /**
   * Recherche des entreprises auprès de l'API publique française.
   *
   * @param {string} query - Terme de recherche (SIREN, SIRET ou texte)
   * @param {object} [options]
   * @param {number} [options.perPage=5]
   * @returns {Promise<{ results: Array<object>, totalResults: number, page: number, perPage: number }>}
   */
  async search(query, options = {}) {
    const perPage = Math.min(Math.max(Number(options.perPage || 5), 1), 25);
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(query)}&per_page=${perPage}`;

    if (this.requestsPerSecond) {
      const now = this.now();
      this.recentRequests = this.recentRequests.filter((at) => now - at < 1000);
      if (this.recentRequests.length >= this.requestsPerSecond) {
        throw new UpstreamError('Company source busy. Retry later.', {
          statusCode: 503, code: 'UPSTREAM_RATE_LIMITED', details: { retryAfter: '1' },
        });
      }
      this.recentRequests.push(now);
    }

    const response = await fetchWithTimeout(url, {
      method: 'GET',
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'api-entreprises-fr/2.0',
      },
    });

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      throw new UpstreamError(
        "L'API publique de l'État limite temporairement le débit de requêtes. Veuillez réessayer.",
        {
          statusCode: 503,
          code: 'UPSTREAM_RATE_LIMITED',
          details: retryAfter ? { retryAfter } : null,
        }
      );
    }

    if (!response.ok) {
      throw new UpstreamError(
        "Le service public des entreprises (API gouvernementale) est temporairement indisponible.",
        {
          statusCode: 502,
          code: 'UPSTREAM_HTTP_ERROR',
          details: { upstreamStatus: response.status },
        }
      );
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      throw new UpstreamError('Format de réponse inattendu reçu du service externe.', {
        statusCode: 502,
        code: 'UPSTREAM_INVALID_CONTENT_TYPE',
      });
    }

    const data = await readJsonWithLimit(response, LIMITS.MAX_UPSTREAM_RESPONSE_BYTES);
    if (!data || !Array.isArray(data.results)) {
      throw new UpstreamError('Structure de données inattendue reçue du service externe.', {
        statusCode: 502,
        code: 'UPSTREAM_INVALID_SCHEMA',
      });
    }

    return {
      results: data.results,
      totalResults: typeof data.total_results === 'number' ? data.total_results : data.results.length,
      page: typeof data.page === 'number' ? data.page : 1,
      perPage: typeof data.per_page === 'number' ? data.per_page : perPage,
    };
  }
}

module.exports = {
  InseeProvider,
};
