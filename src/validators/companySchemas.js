'use strict';

const { z } = require('zod');
const { LIMITS } = require('../config/constants');
const { sanitizeText } = require('../utils/validators');

const companyQuerySchema = z.object({
  q: z
    .string({
      required_error: "Le paramètre de requête 'q' (SIREN, SIRET ou nom) est obligatoire.",
      invalid_type_error: "Le paramètre de requête 'q' doit être une chaîne unique.",
    })
    .transform(sanitizeText)
    .refine((val) => val.length >= LIMITS.MIN_QUERY_LENGTH, {
      message: `Le paramètre 'q' doit contenir au moins ${LIMITS.MIN_QUERY_LENGTH} caractères.`,
    })
    .refine((val) => val.length <= LIMITS.MAX_QUERY_LENGTH, {
      message: `Le paramètre 'q' ne doit pas dépasser ${LIMITS.MAX_QUERY_LENGTH} caractères.`,
    }),
});

const companySearchPreviewSchema = z.object({
  q: companyQuerySchema.shape.q,
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val) => {
      if (val === undefined) return LIMITS.DEFAULT_DISAMBIGUATION_RESULTS;
      const num = Number(val);
      return Number.isFinite(num) ? Math.trunc(num) : NaN;
    })
    .refine((num) => Number.isInteger(num) && num >= 1 && num <= LIMITS.MAX_SEARCH_RESULTS, {
      message: `Le paramètre 'limit' doit être un entier entre 1 et ${LIMITS.MAX_SEARCH_RESULTS}.`,
    }),
});

module.exports = {
  companyQuerySchema,
  companySearchPreviewSchema,
};
