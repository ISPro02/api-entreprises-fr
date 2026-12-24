'use strict';

const { AppError } = require('../utils/errors');

/**
 * Gestionnaire 404 pour toute route inconnue.
 */
function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Route introuvable.',
      request_id: req.id || null,
    },
  });
}

/**
 * Gestionnaire centralisé d'erreurs.
 * Ne renvoie JAMAIS de stack trace, secret ou détail interne au client.
 */
function createErrorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    // Erreur de syntaxe JSON envoyée par le client (express.json)
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Corps JSON malformé.',
          request_id: req.id || null,
        },
      });
    }

    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'La requête dépasse la taille maximale autorisée.',
          request_id: req.id || null,
        },
      });
    }

    const isAppError = err instanceof AppError;
    const statusCode = isAppError ? err.statusCode : 500;
    const code = isAppError ? err.code : 'INTERNAL_ERROR';
    const message =
      isAppError && err.expose
        ? err.message
        : 'Une erreur interne est survenue. Veuillez réessayer ultérieurement.';

    if (logger) {
      const logPayload = {
        requestId: req.id || null,
        method: req.method,
        path: req.path,
        statusCode,
        code,
        errName: err?.name,
        errMessage: err?.message,
      };
      if (statusCode >= 500) {
        logger.error(logPayload, 'Erreur serveur non gérée ou upstream');
      } else {
        logger.warn(logPayload, 'Erreur client gérée');
      }
    }

    if (res.headersSent) {
      return;
    }

    if (isAppError && err.details?.retryAfter) {
      res.setHeader('Retry-After', String(err.details.retryAfter));
    }

    res.status(statusCode).json({
      error: {
        code,
        message,
        ...(isAppError && err.expose && err.details ? { details: err.details } : {}),
        request_id: req.id || null,
      },
    });
  };
}

module.exports = {
  notFoundHandler,
  createErrorHandler,
};
