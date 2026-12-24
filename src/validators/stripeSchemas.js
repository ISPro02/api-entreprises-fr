'use strict';

const { z } = require('zod');
const { isSafeHttpUrl } = require('../utils/validators');

function createCheckoutBodySchema(allowHttpLocalhost = false) {
  return z.object({
    packId: z
      .string({
        required_error: "L'identifiant de pack de crédits 'packId' est obligatoire.",
      })
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/, 'packId contient des caractères non autorisés.'),
    quantity: z.number().int().min(1).max(20).optional().default(1),
    successUrl: z
      .string()
      .url()
      .refine((url) => isSafeHttpUrl(url, allowHttpLocalhost), {
        message: 'successUrl doit utiliser HTTPS.',
      })
      .optional(),
    cancelUrl: z
      .string()
      .url()
      .refine((url) => isSafeHttpUrl(url, allowHttpLocalhost), {
        message: 'cancelUrl doit utiliser HTTPS.',
      })
      .optional(),
  });
}

const transactionsQuerySchema = z.object({
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val) => {
      if (val === undefined) return 20;
      const num = Number(val);
      return Number.isFinite(num) ? Math.trunc(num) : NaN;
    })
    .refine((num) => Number.isInteger(num) && num >= 1 && num <= 100, {
      message: "Le paramètre 'limit' doit être un entier entre 1 et 100.",
    }),
  offset: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val) => {
      if (val === undefined) return 0;
      const num = Number(val);
      return Number.isFinite(num) ? Math.trunc(num) : NaN;
    })
    .refine((num) => Number.isInteger(num) && num >= 0 && num <= 10000, {
      message: "Le paramètre 'offset' doit être un entier entre 0 et 10000.",
    }),
});

module.exports = {
  createCheckoutBodySchema,
  transactionsQuerySchema,
};
