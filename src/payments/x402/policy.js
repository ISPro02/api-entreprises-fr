'use strict';

const { NETWORK_BY_ID, LIMITS } = require('../../config/constants');
const { PaymentPolicyError } = require('../../utils/errors');
const { sameEvmAddress, atomicUnitsToDecimal } = require('../../utils/validators');
const { x402ChallengeSchema } = require('../../validators/mcpSchemas');

/**
 * Politique stricte de validation client-side des challenges HTTP 402 (x402).
 * Empêche toute signature aveugle par le client MCP :
 *   - Réseau strictement conforme à la configuration autorisée (jamais de fallback silencieux).
 *   - Schéma de paiement strictement 'exact'.
 *   - Contrat USDC natif officiel correspondant exactement au réseau.
 *   - Destinataire `payTo` présent dans la liste blanche explicite.
 *   - Domaine EIP-712 conforme (name & version si fournis).
 *   - Plafond strict par opération (`maxPerRequestAtomic`).
 *   - Plafond cumulé par session (`maxCumulativeAtomic`).
 *   - Délai de validité maximal (`maxTimeoutSeconds`).
 *   - Origine de la ressource conforme à l'URL cible attendue (si renseignée).
 */
class X402PaymentPolicy {
  /**
   * @param {object} options
   * @param {string} options.allowedNetwork - 'base' | 'base-sepolia' | 'eip155:8453' | 'eip155:84532'
   * @param {string[]} options.allowedPayTo - Liste blanche des adresses bénéficiaires autorisées
   * @param {string|bigint} options.maxPerRequestAtomic - Plafond par appel (ex: 150000n = 0.15 USDC)
   * @param {string|bigint} options.maxCumulativeAtomic - Plafond cumulé de session (ex: 1500000n = 1.50 USDC)
   * @param {number} [options.maxTimeoutSeconds=300] - Durée max de validité de l'autorisation EIP-3009
   * @param {string[]} [options.allowedHosts] - Noms d'hôtes autorisés pour la ressource
   */
  constructor(options) {
    const networkConfig = NETWORK_BY_ID[options.allowedNetwork];
    if (!networkConfig) {
      throw new Error(`Réseau x402 non supporté dans la politique : ${options.allowedNetwork}`);
    }
    if (!Array.isArray(options.allowedPayTo) || options.allowedPayTo.length === 0) {
      throw new Error('allowedPayTo doit contenir au moins une adresse bénéficiaire autorisée.');
    }

    this.networkConfig = networkConfig;
    this.allowedPayTo = options.allowedPayTo;
    this.maxPerRequestAtomic = BigInt(options.maxPerRequestAtomic);
    this.maxCumulativeAtomic = BigInt(options.maxCumulativeAtomic);
    this.maxTimeoutSeconds = options.maxTimeoutSeconds || LIMITS.MAX_X402_TIMEOUT_SECONDS;
    this.allowedHosts = Array.isArray(options.allowedHosts)
      ? options.allowedHosts.map((h) => h.toLowerCase())
      : null;

    if (this.maxPerRequestAtomic <= 0n) {
      throw new Error('maxPerRequestAtomic doit être strictement positif.');
    }
    if (this.maxCumulativeAtomic < this.maxPerRequestAtomic) {
      throw new Error('maxCumulativeAtomic doit être >= maxPerRequestAtomic.');
    }

    this.spentAtomic = 0n;
    this.paymentsCount = 0;
  }

  /**
   * Valide un challenge HTTP 402 brut et sélectionne l'unique requirement conforme.
   * Lève PaymentPolicyError si aucun requirement ne passe TOUS les contrôles.
   *
   * @param {unknown} rawChallenge
   * @param {string} expectedTargetUrl
   * @returns {{ x402Version: number, requirement: object, amountAtomic: bigint }}
   */
  validateAndSelect(rawChallenge, expectedTargetUrl) {
    const parsed = x402ChallengeSchema.safeParse(rawChallenge);
    if (!parsed.success) {
      throw new PaymentPolicyError('Challenge x402 malformé ou schéma non conforme.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const challenge = parsed.data;
    const expectedUrl = new URL(expectedTargetUrl);
    const expectedHost = expectedUrl.hostname.toLowerCase();

    // Validation de l'origine ressource si fournie dans le challenge
    const resourceUrl =
      typeof challenge.resource === 'string' ? challenge.resource : challenge.resource?.url;
    if (resourceUrl) {
      let parsedResource;
      try {
        parsedResource = new URL(resourceUrl);
      } catch {
        throw new PaymentPolicyError('URL de ressource invalide dans le challenge x402.');
      }
      const resourceHost = parsedResource.hostname.toLowerCase();
      if (parsedResource.origin !== expectedUrl.origin || parsedResource.username || parsedResource.password) {
        throw new PaymentPolicyError(
          'Hôte ou origine de ressource inattendu dans le challenge x402.'
        );
      }
      if (this.allowedHosts && !this.allowedHosts.includes(resourceHost)) {
        throw new PaymentPolicyError(`Hôte non autorisé par la politique MCP : ${resourceHost}`);
      }
    } else if (this.allowedHosts && !this.allowedHosts.includes(expectedHost)) {
      throw new PaymentPolicyError(`Destination non autorisée par la politique MCP : ${expectedHost}`);
    }

    const rejectionReasons = [];

    for (const req of challenge.accepts) {
      // 1. Schéma exact uniquement
      if (req.scheme !== 'exact') {
        rejectionReasons.push(`scheme non autorisé: ${req.scheme}`);
        continue;
      }

      // 2. Réseau strictement identique (Base Mainnet OU Base Sepolia)
      const reqNet = NETWORK_BY_ID[req.network];
      if (!reqNet || reqNet.chainId !== this.networkConfig.chainId) {
        rejectionReasons.push(
          `réseau non autorisé: ${req.network} (attendu: ${this.networkConfig.caip2} ou ${this.networkConfig.id})`
        );
        continue;
      }

      // 3. Contrat USDC natif officiel pour ce réseau
      if (!sameEvmAddress(req.asset, this.networkConfig.usdcAddress)) {
        rejectionReasons.push(
          `contrat token non autorisé: ${req.asset} (attendu: ${this.networkConfig.usdcAddress})`
        );
        continue;
      }

      // 4. Adresse bénéficiaire dans la liste blanche
      const payToAllowed = this.allowedPayTo.some((addr) => sameEvmAddress(addr, req.payTo));
      if (!payToAllowed) {
        rejectionReasons.push(`destinataire non autorisé: ${req.payTo}`);
        continue;
      }

      // 5. Domaine EIP-712 cohérent si précisé
      if (req.extra?.name && req.extra.name !== this.networkConfig.eip712Domain.name) {
        rejectionReasons.push(
          `domaine EIP-712 name invalide: ${req.extra.name} (attendu: ${this.networkConfig.eip712Domain.name})`
        );
        continue;
      }
      if (req.extra?.version && req.extra.version !== this.networkConfig.eip712Domain.version) {
        rejectionReasons.push(
          `domaine EIP-712 version invalide: ${req.extra.version} (attendu: ${this.networkConfig.eip712Domain.version})`
        );
        continue;
      }

      // Only a bounded EIP-3009 transfer may be signed. Permit2 and approval
      // extensions have different authorization semantics and are not budgeted here.
      if (req.extra?.assetTransferMethod !== undefined && req.extra.assetTransferMethod !== 'eip3009') {
        rejectionReasons.push('unsupported asset transfer method');
        continue;
      }

      // Match the exact field the SDK signs for each protocol version. In
      // particular, a v1 challenge must not budget amount but sign maxAmountRequired.
      const rawAmount = challenge.x402Version === 1 ? req.maxAmountRequired : req.amount;
      if (req.amount !== undefined && req.maxAmountRequired !== undefined &&
          BigInt(req.amount) !== BigInt(req.maxAmountRequired)) {
        rejectionReasons.push('conflicting payment amounts');
        continue;
      }
      if (!rawAmount || !/^\d+$/.test(rawAmount)) {
        rejectionReasons.push('montant absent ou invalide');
        continue;
      }
      const amountAtomic = BigInt(rawAmount);
      if (amountAtomic <= 0n) {
        rejectionReasons.push('montant nul ou négatif');
        continue;
      }
      if (amountAtomic > this.maxPerRequestAtomic) {
        rejectionReasons.push(
          `montant ${atomicUnitsToDecimal(amountAtomic)} USDC dépasse le plafond par opération (${atomicUnitsToDecimal(this.maxPerRequestAtomic)} USDC)`
        );
        continue;
      }

      // 7. Plafond cumulé de session
      if (this.spentAtomic + amountAtomic > this.maxCumulativeAtomic) {
        rejectionReasons.push(
          `budget cumulé dépassé (${atomicUnitsToDecimal(this.spentAtomic + amountAtomic)} > ${atomicUnitsToDecimal(this.maxCumulativeAtomic)} USDC)`
        );
        continue;
      }

      // 8. Timeout de validité EIP-3009 borné
      if (req.maxTimeoutSeconds === undefined || req.maxTimeoutSeconds > this.maxTimeoutSeconds) {
        rejectionReasons.push(
          `maxTimeoutSeconds trop élevé: ${req.maxTimeoutSeconds}s (max: ${this.maxTimeoutSeconds}s)`
        );
        continue;
      }

      return {
        x402Version: challenge.x402Version,
        requirement: {
          ...req,
          extra: req.extra && {
            name: req.extra.name,
            version: req.extra.version,
            ...(req.extra.assetTransferMethod === 'eip3009' ? { assetTransferMethod: 'eip3009' } : {}),
          },
        },
        amountAtomic,
      };
    }

    throw new PaymentPolicyError('Aucun requirement du challenge x402 ne satisfait la politique de sécurité.', {
      reasons: rejectionReasons,
    });
  }

  /**
   * Réserve un montant avant l'envoi effectif (évite les dépassements concurrents).
   * @param {bigint} amountAtomic
   * @returns {() => void} fonction commit / rollback
   */
  reserve(amountAtomic) {
    if (typeof amountAtomic !== 'bigint' || amountAtomic <= 0n || amountAtomic > this.maxPerRequestAtomic) {
      throw new PaymentPolicyError('Montant de réservation hors limites.');
    }
    if (this.spentAtomic + amountAtomic > this.maxCumulativeAtomic) {
      throw new PaymentPolicyError('Budget cumulé de session insuffisant pour cette opération.');
    }
    this.spentAtomic += amountAtomic;
    this.paymentsCount += 1;
    let released = false;

    return {
      commit: () => {
        released = true;
      },
      rollback: () => {
        if (!released) {
          this.spentAtomic -= amountAtomic;
          this.paymentsCount -= 1;
          released = true;
        }
      },
    };
  }

  getSummary() {
    return {
      network: this.networkConfig.id,
      networkCaip2: this.networkConfig.caip2,
      usdcAddress: this.networkConfig.usdcAddress,
      maxPerRequestUsdc: atomicUnitsToDecimal(this.maxPerRequestAtomic),
      maxCumulativeUsdc: atomicUnitsToDecimal(this.maxCumulativeAtomic),
      spentUsdc: atomicUnitsToDecimal(this.spentAtomic),
      remainingUsdc: atomicUnitsToDecimal(this.maxCumulativeAtomic - this.spentAtomic),
      paymentsCount: this.paymentsCount,
    };
  }
}

module.exports = {
  X402PaymentPolicy,
};
