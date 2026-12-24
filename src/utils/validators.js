'use strict';

const EVM_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
const SIREN_REGEX = /^\d{9}$/;
const SIRET_REGEX = /^\d{14}$/;
// Autorise lettres unicode, chiffres, espaces et ponctuation courante des raisons sociales.
// Exclut les caractères de contrôle.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;

/**
 * Vérifie la somme de contrôle de Luhn sur une chaîne numérique.
 * Exception historique INSEE : les établissements de La Poste (SIREN 356000000)
 * suivent la règle de somme des chiffres modulo 5 pour le SIRET.
 *
 * @param {string} digits
 * @returns {boolean}
 */
function isValidLuhn(digits) {
  if (!/^\d+$/.test(digits)) return false;

  // Exception historique officielle INSEE pour La Poste (SIREN 356000000)
  if (digits.length === 14 && digits.startsWith('356000000')) {
    let sum = 0;
    for (let i = 0; i < digits.length; i += 1) {
      sum += Number(digits[i]);
    }
    return sum % 5 === 0;
  }

  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Normalise une chaîne potentiellement SIREN/SIRET en retirant espaces et tirets.
 * @param {string} input
 * @returns {string}
 */
function stripIdentifierSeparators(input) {
  return String(input).replace(/[\s.-]+/g, '');
}

/**
 * Détermine le type de recherche d'entreprise à partir de la requête brute.
 * Distingue strictement SIREN (9 chiffres), SIRET (14 chiffres) et recherche textuelle.
 *
 * @param {string} rawQuery
 * @returns {{ type: 'siren' | 'siret' | 'text', value: string, validChecksum: boolean | null }}
 */
function classifyCompanyQuery(rawQuery) {
  const trimmed = String(rawQuery).trim();
  const compact = stripIdentifierSeparators(trimmed);

  if (SIREN_REGEX.test(compact)) {
    return {
      type: 'siren',
      value: compact,
      validChecksum: isValidLuhn(compact),
    };
  }

  if (SIRET_REGEX.test(compact)) {
    return {
      type: 'siret',
      value: compact,
      validChecksum: isValidLuhn(compact),
    };
  }

  return {
    type: 'text',
    value: trimmed.replace(/\s+/g, ' '),
    validChecksum: null,
  };
}

/**
 * Retire les caractères de contrôle et normalise les espaces.
 * @param {string} value
 * @returns {string}
 */
function sanitizeText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_REGEX, '').trim();
}

/**
 * Vérifie si une chaîne est une adresse EVM syntaxiquement valide (20 octets hex).
 * @param {string} value
 * @returns {boolean}
 */
function isValidEvmAddress(value) {
  return typeof value === 'string' && EVM_ADDRESS_REGEX.test(value);
}

/**
 * Compare deux adresses EVM sans tenir compte de la casse.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameEvmAddress(a, b) {
  if (!isValidEvmAddress(a) || !isValidEvmAddress(b)) return false;
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Convertit un montant décimal USD/USDC en unités atomiques entières (6 décimales)
 * sans arithmétique flottante.
 * Ex: "0.15" -> "150000", "0.29" -> "290000" (évite 289999.99999999994).
 *
 * @param {string|number} decimalAmount
 * @param {number} [decimals=6]
 * @returns {bigint}
 */
function decimalToAtomicUnits(decimalAmount, decimals = 6) {
  const str = String(decimalAmount).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) {
    throw new Error(`Montant décimal invalide : "${str}"`);
  }
  const intPart = match[1];
  const fracPart = match[2] || '';
  if (fracPart.length > decimals) {
    throw new Error(`Trop de décimales (max ${decimals}) pour le montant "${str}"`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  return BigInt(intPart + paddedFrac);
}

/**
 * Formate des unités atomiques (bigint ou chaîne entière) en montant décimal lisible.
 * Ex: "150000", 6 -> "0.15"
 *
 * @param {string|bigint|number} atomicAmount
 * @param {number} [decimals=6]
 * @returns {string}
 */
function atomicUnitsToDecimal(atomicAmount, decimals = 6) {
  const value = BigInt(atomicAmount);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  const formatted = frac ? `${whole}.${frac}` : whole.toString();
  return negative ? `-${formatted}` : formatted;
}

/**
 * Vérifie qu'une URL est valide et utilise HTTPS (ou HTTP uniquement en localhost/dev).
 *
 * @param {string} rawUrl
 * @param {boolean} [allowHttpLocalhost=false]
 * @returns {boolean}
 */
function isSafeHttpUrl(rawUrl, allowHttpLocalhost = false) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    if (
      allowHttpLocalhost &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '::1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

module.exports = {
  EVM_ADDRESS_REGEX,
  SIREN_REGEX,
  SIRET_REGEX,
  isValidLuhn,
  stripIdentifierSeparators,
  classifyCompanyQuery,
  sanitizeText,
  isValidEvmAddress,
  sameEvmAddress,
  decimalToAtomicUnits,
  atomicUnitsToDecimal,
  isSafeHttpUrl,
};
