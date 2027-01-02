'use strict';

const { z } = require('zod');
const { LIMITS } = require('../config/constants');
const { sanitizeText, EVM_ADDRESS_REGEX } = require('../utils/validators');

const verifyFrenchCompanyInputSchema = {
  query: z
    .string()
    .transform(sanitizeText)
    .refine((val) => val.length >= LIMITS.MIN_QUERY_LENGTH, {
      message: `La requête doit contenir au moins ${LIMITS.MIN_QUERY_LENGTH} caractères.`,
    })
    .refine((val) => val.length <= LIMITS.MAX_QUERY_LENGTH, {
      message: `La requête ne doit pas dépasser ${LIMITS.MAX_QUERY_LENGTH} caractères.`,
    })
    .describe(
      "Numéro SIREN (9 chiffres), SIRET (14 chiffres) ou dénomination sociale de l'entreprise française à consulter (ex: '552032534' ou 'Danone')."
    ),
};

const x402RequirementV2Schema = z.object({
  scheme: z.string().min(1),
  network: z.string().min(1),
  amount: z.string().regex(/^\d+$/).optional(),
  maxAmountRequired: z.string().regex(/^\d+$/).optional(),
  asset: z.string().regex(EVM_ADDRESS_REGEX, 'Adresse asset EVM invalide'),
  payTo: z.string().regex(EVM_ADDRESS_REGEX, 'Adresse payTo EVM invalide'),
  maxTimeoutSeconds: z.number().int().positive().max(3600).optional(),
  extra: z
    .object({
      name: z.string().optional(),
      version: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

const x402ChallengeSchema = z.object({
  x402Version: z.number().int().min(1).max(2),
  error: z.string().optional(),
  resource: z
    .union([
      z.string(),
      z
        .object({
          url: z.string().optional(),
          description: z.string().optional(),
          mimeType: z.string().optional(),
        })
        .passthrough(),
    ])
    .optional(),
  accepts: z.array(x402RequirementV2Schema).min(1),
});

module.exports = {
  verifyFrenchCompanyInputSchema,
  x402RequirementV2Schema,
  x402ChallengeSchema,
};
