'use strict';

/**
 * Hiérarchie d'erreurs applicatives permettant de distinguer les erreurs
 * exposables au client des erreurs internes (jamais divulguées).
 */
class AppError extends Error {
  /**
   * @param {string} message - Message sûr pour le client HTTP
   * @param {object} options
   * @param {number} [options.statusCode=500]
   * @param {string} [options.code='INTERNAL_ERROR']
   * @param {boolean} [options.expose=true]
   * @param {object} [options.details]
   * @param {Error} [options.cause]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.statusCode = options.statusCode || 500;
    this.code = options.code || 'INTERNAL_ERROR';
    this.expose = options.expose !== undefined ? options.expose : this.statusCode < 500;
    this.details = options.details || null;
  }
}

class BadRequestError extends AppError {
  constructor(message = 'Requête invalide.', details = null) {
    super(message, { statusCode: 400, code: 'BAD_REQUEST', expose: true, details });
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Authentification requise.') {
    super(message, { statusCode: 401, code: 'UNAUTHORIZED', expose: true });
  }
}

class PaymentRequiredError extends AppError {
  constructor(message = 'Paiement requis.', details = null) {
    super(message, { statusCode: 402, code: 'PAYMENT_REQUIRED', expose: true, details });
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Accès interdit.') {
    super(message, { statusCode: 403, code: 'FORBIDDEN', expose: true });
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Ressource introuvable.', details = null) {
    super(message, { statusCode: 404, code: 'NOT_FOUND', expose: true, details });
  }
}

class ConflictError extends AppError {
  constructor(message = 'Conflit de ressource.', details = null) {
    super(message, { statusCode: 409, code: 'CONFLICT', expose: true, details });
  }
}

class TooManyRequestsError extends AppError {
  constructor(message = 'Trop de requêtes.', details = null) {
    super(message, { statusCode: 429, code: 'RATE_LIMITED', expose: true, details });
  }
}

class UpstreamError extends AppError {
  constructor(message = 'Service externe indisponible.', options = {}) {
    super(message, {
      statusCode: options.statusCode || 502,
      code: options.code || 'UPSTREAM_ERROR',
      expose: true,
      details: options.details || null,
      cause: options.cause,
    });
  }
}

class PaymentPolicyError extends AppError {
  constructor(message = 'Challenge de paiement refusé par la politique de sécurité.', details = null) {
    super(message, {
      statusCode: 400,
      code: 'PAYMENT_POLICY_VIOLATION',
      expose: true,
      details,
    });
  }
}

module.exports = {
  AppError,
  BadRequestError,
  UnauthorizedError,
  PaymentRequiredError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  TooManyRequestsError,
  UpstreamError,
  PaymentPolicyError,
};
