'use strict';

const crypto = require('crypto');
const { LIMITS } = require('../config/constants');

/**
 * Génère une clé API cryptographiquement aléatoire avec préfixe identifiable.
 * La clé en clair n'est retournée qu'une seule fois à la création et n'est jamais
 * persistée en base (seul son hash HMAC-SHA256 est stocké).
 *
 * @param {'live' | 'test'} [mode='live']
 * @returns {{ apiKey: string, keyPrefix: string }}
 */
function generateApiKey(mode = 'live') {
  const prefix =
    mode === 'test' ? LIMITS.DEFAULT_API_KEY_PREFIX_TEST : LIMITS.DEFAULT_API_KEY_PREFIX_LIVE;
  const secret = crypto.randomBytes(24).toString('base64url');
  const apiKey = `${prefix}${secret}`;
  const keyPrefix = apiKey.slice(0, prefix.length + 8);
  return { apiKey, keyPrefix };
}

/**
 * Calcule le hash HMAC-SHA256 d'une clé API avec un poivre (pepper) serveur.
 *
 * @param {string} apiKey
 * @param {string} pepper
 * @returns {string} Hash hexadécimal (64 chars)
 */
function hashApiKey(apiKey, pepper) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error('apiKey requise pour le hachage');
  }
  if (!pepper || typeof pepper !== 'string' || pepper.length < 16) {
    throw new Error('API_KEY_PEPPER doit contenir au moins 16 caractères');
  }
  return crypto.createHmac('sha256', pepper).update(apiKey, 'utf8').digest('hex');
}

/**
 * Comparaison en temps constant de deux empreintes hexadécimales.
 *
 * @param {string} hashA
 * @param {string} hashB
 * @returns {boolean}
 */
function safeEqualHex(hashA, hashB) {
  if (typeof hashA !== 'string' || typeof hashB !== 'string') return false;
  if (hashA.length !== hashB.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(hashA, 'hex'), Buffer.from(hashB, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Calcule un hash SHA-256 hexadécimal déterministe (pour déduplication de logs/nonces).
 * @param {string} value
 * @returns {string}
 */
function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

module.exports = {
  generateApiKey,
  hashApiKey,
  safeEqualHex,
  sha256Hex,
};
