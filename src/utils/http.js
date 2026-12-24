'use strict';

const { LIMITS } = require('../config/constants');
const { UpstreamError } = require('./errors');

/**
 * Lit le corps d'une réponse Fetch en appliquant un plafond strict en octets
 * afin d'empêcher tout déni de service par épuisement mémoire.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readBodyWithLimit(response, maxBytes = LIMITS.MAX_UPSTREAM_RESPONSE_BYTES) {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new UpstreamError('La réponse du service externe dépasse la taille maximale autorisée.', {
        statusCode: 502,
        code: 'UPSTREAM_RESPONSE_TOO_LARGE',
      });
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new UpstreamError('La réponse du service externe dépasse la taille maximale autorisée.', {
        statusCode: 502,
        code: 'UPSTREAM_RESPONSE_TOO_LARGE',
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new UpstreamError('La réponse du service externe dépasse la taille maximale autorisée.', {
        statusCode: 502,
        code: 'UPSTREAM_RESPONSE_TOO_LARGE',
      });
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Parse du JSON de façon sécurisée depuis une réponse Fetch (taille bornée).
 *
 * @param {Response} response
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
async function readJsonWithLimit(response, maxBytes = LIMITS.MAX_UPSTREAM_RESPONSE_BYTES) {
  const rawText = await readBodyWithLimit(response, maxBytes);
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new UpstreamError('Réponse JSON invalide reçue du service externe.', {
      statusCode: 502,
      code: 'UPSTREAM_INVALID_JSON',
      cause: err,
    });
  }
}

/**
 * Effectue une requête HTTP avec timeout, blocage des redirections non désirées
 * et gestion cohérente des erreurs réseau.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}) {
  const {
    timeoutMs = LIMITS.DEFAULT_UPSTREAM_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    redirect = 'error',
    ...fetchOptions
  } = options;

  try {
    return await fetchImpl(url, {
      ...fetchOptions,
      redirect,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new UpstreamError("Délai d'attente dépassé lors de l'appel au service externe.", {
        statusCode: 504,
        code: 'UPSTREAM_TIMEOUT',
        cause: err,
      });
    }
    throw new UpstreamError('Impossible de joindre le service externe.', {
      statusCode: 502,
      code: 'UPSTREAM_UNAVAILABLE',
      cause: err,
    });
  }
}

module.exports = {
  readBodyWithLimit,
  readJsonWithLimit,
  fetchWithTimeout,
};
