'use strict';

const { SIREN_REGEX, isValidLuhn } = require('./validators');

/**
 * Calcule le numéro de TVA intracommunautaire français théorique à partir d'un SIREN valide.
 * Formule officielle française :
 *   clé = (12 + 3 * (SIREN % 97)) % 97
 *   TVA = "FR" + clé (2 chiffres) + SIREN
 *
 * Attention : un numéro calculé mathématiquement n'atteste pas de l'assujettissement
 * réel à la TVA (franchise en base, associations, etc.) ni d'une validation VIES.
 *
 * @param {string|number|null|undefined} siren
 * @returns {string|null}
 */
function calculateFrenchVat(siren) {
  if (siren === null || siren === undefined) return null;
  const cleanSiren = String(siren).replace(/[\s.-]+/g, '');
  if (!SIREN_REGEX.test(cleanSiren)) return null;
  if (!isValidLuhn(cleanSiren)) return null;

  const sirenNum = Number(cleanSiren);
  const key = (12 + 3 * (sirenNum % 97)) % 97;
  const formattedKey = String(key).padStart(2, '0');
  return `FR${formattedKey}${cleanSiren}`;
}

/**
 * Résout le numéro de TVA en privilégiant le champ officiel retourné par l'API source
 * s'il est disponible et syntaxiquement valide, sinon calcule la valeur théorique.
 *
 * @param {object} company - Données brutes API gouv
 * @returns {{ value: string|null, source: 'api_gouv' | 'calculated_unverified' | 'unavailable', vies_verified: false }}
 */
function resolveCompanyVat(company) {
  if (!company) {
    return { value: null, source: 'unavailable', vies_verified: false };
  }

  const upstreamTva =
    typeof company.tva === 'string' && /^FR[0-9A-Z]{2}\d{9}$/.test(company.tva.trim())
      ? company.tva.trim()
      : null;

  if (upstreamTva) {
    return { value: upstreamTva, source: 'api_gouv', vies_verified: false };
  }

  const calculated = calculateFrenchVat(company.siren);
  if (calculated) {
    return { value: calculated, source: 'calculated_unverified', vies_verified: false };
  }

  return { value: null, source: 'unavailable', vies_verified: false };
}

module.exports = {
  calculateFrenchVat,
  resolveCompanyVat,
};
