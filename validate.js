'use strict';

const { BadRequestError } = require('../utils/errors');

/**
 * Middleware générique de validation Zod pour `req.query` ou `req.body`.
 *
 * @param {'query' | 'body'} source
 * @param {import('zod').ZodTypeAny} schema
 */
function validateRequest(source, schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source] || {});
    if (!result.success) {
      const issues = result.error.issues.map((issue) => ({
        field: issue.path.join('.') || source,
        message: issue.message,
      }));
      return next(new BadRequestError(issues[0]?.message || 'Paramètres de requête invalides.', { issues }));
    }
    req.validated = req.validated || {};
    req.validated[source] = result.data;
    return next();
  };
}

module.exports = {
  validateRequest,
};
