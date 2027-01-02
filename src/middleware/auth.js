'use strict';

const { UnauthorizedError, ForbiddenError } = require('../utils/errors');

/**
 * Extrait la clé API depuis `Authorization: Bearer <key>` ou `X-API-Key: <key>`.
 * @param {import('express').Request} req
 * @returns {string|null}
 */
function extractApiKey(req) {
  const xApiKey = req.get('x-api-key');
  const bearer = req.get('authorization');
  if ((xApiKey !== undefined && bearer !== undefined) ||
      (req.headersDistinct?.authorization?.length || 0) > 1 ||
      (req.headersDistinct?.['x-api-key']?.length || 0) > 1) {
    throw new UnauthorizedError('Une seule clé API est autorisée.');
  }
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }

  const authHeader = req.get('authorization');
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
    if (match && match[1]) {
      return match[1];
    }
  }

  if (xApiKey !== undefined || bearer !== undefined) {
    throw new UnauthorizedError('Format de clé API invalide.');
  }
  return null;
}

/**
 * Crée les middlewares d'authentification par clé API (HMAC-SHA256 en base).
 *
 * @param {import('../database/repositories/usersRepo').UsersRepository|null} usersRepo
 */
function createAuthMiddlewares(usersRepo) {
  /**
   * Authentification optionnelle : renseigne `req.auth` si une clé valide est fournie.
   * Rejette explicitement (401) si une clé est fournie mais invalide/révoquée.
   */
  async function optionalApiKeyAuth(req, _res, next) {
    try {
      const apiKey = extractApiKey(req);
      if (!apiKey) {
        req.auth = null;
        return next();
      }
      if (!usersRepo) {
        return next(new UnauthorizedError('Authentification par clé API indisponible (base non configurée).'));
      }
      const identity = await usersRepo.authenticateApiKey(apiKey);
      if (!identity) {
        return next(new UnauthorizedError('Clé API invalide, expirée ou révoquée.'));
      }
      req.auth = identity;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  /**
   * Authentification obligatoire avec vérification optionnelle de scope.
   * @param {string} [requiredScope]
   */
  function requireApiKeyAuth(requiredScope) {
    return async (req, _res, next) => {
      try {
        const apiKey = extractApiKey(req);
        if (!apiKey) {
          return next(
            new UnauthorizedError("Clé API requise (en-tête 'Authorization: Bearer ...' ou 'X-API-Key').")
          );
        }
        if (!usersRepo) {
          return next(new UnauthorizedError('Authentification indisponible (base non configurée).'));
        }
        const identity = await usersRepo.authenticateApiKey(apiKey);
        if (!identity) {
          return next(new UnauthorizedError('Clé API invalide, expirée ou révoquée.'));
        }
        if (requiredScope && !identity.scopes.includes(requiredScope)) {
          return next(new ForbiddenError(`Permission insuffisante (scope requis : '${requiredScope}').`));
        }
        req.auth = identity;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  return {
    optionalApiKeyAuth,
    requireApiKeyAuth,
  };
}

module.exports = {
  extractApiKey,
  createAuthMiddlewares,
};
