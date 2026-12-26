'use strict';

const crypto = require('crypto');
const helmet = require('helmet');
const cors = require('cors');
const pinoHttp = require('pino-http');

/**
 * Injecte un identifiant de requête sûr (X-Request-Id) pour corrélation de logs
 * et traçabilité financière sans exposer d'information interne.
 */
function requestIdMiddleware(req, res, next) {
  const incoming = req.get('x-request-id');
  const isSafe = typeof incoming === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(incoming);
  const requestId = isSafe ? incoming : crypto.randomUUID();
  req.id = requestId;
  // Never reuse a private balance or a paid response across requests.
  if (/^\/(?:api\/(?:account|company|stripe)|mcp)(?:\/|$)/i.test(req.path)) {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  res.setHeader('X-Request-Id', requestId);
  next();
}

/**
 * En-têtes de sécurité HTTP via Helmet.
 */
function createHelmetMiddleware() {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: {
      maxAge: 31_536_000,
      includeSubDomains: true,
    },
    referrerPolicy: { policy: 'no-referrer' },
  });
}

/**
 * Politique CORS explicite :
 * - En production avec CORS_ALLOWED_ORIGINS configuré : liste blanche stricte.
 * - Les requêtes serveur-à-serveur / agents IA (sans en-tête Origin) restent autorisées.
 * - Expose X-PAYMENT-RESPONSE, PAYMENT-RESPONSE, X-Request-Id et Retry-After.
 */
function createCorsMiddleware(config) {
  const allowed = new Set(config.corsAllowedOrigins || []);

  return cors({
    origin(origin, callback) {
      // Autorise les clients non-navigateur (agents IA, curl, MCP, serveurs)
      if (!origin) return callback(null, true);
      if (allowed.size === 0) {
        return config.isProduction ? callback(null, false) : callback(null, true);
      }
      return callback(null, allowed.has(origin));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: config.isBusiness
      ? ['Content-Type', 'Authorization', 'X-API-Key', 'MCP-Protocol-Version', 'X-Request-Id']
      : [
      'Content-Type',
      'Authorization',
      'X-API-Key',
      'MCP-Protocol-Version',
      'X-PAYMENT',
      'PAYMENT-SIGNATURE',
      'X-Request-Id',
    ],
    exposedHeaders: config.isBusiness ? ['X-Request-Id', 'Retry-After'] : [
      'X-Refund-Review',
      'PAYMENT-REQUIRED',
      'X-PAYMENT-RESPONSE',
      'PAYMENT-RESPONSE',
      'X-Request-Id',
      'Retry-After',
      'X-Credits-Remaining',
      'X-Payment-Method',
    ],
    maxAge: 600,
    credentials: false,
  });
}

/**
 * Logger HTTP structuré excluant les en-têtes sensibles et évitant le bruit sur /health.
 */
function createHttpLoggerMiddleware(logger, { privateAccess = false } = {}) {
  return pinoHttp({
    logger,
    genReqId: (req) => req.id,
    autoLogging: {
      ignore: (req) => req.url === '/health',
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          path: req.url ? req.url.split('?')[0] : '',
          ...(privateAccess ? {} : { remoteAddress: req.remoteAddress }),
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  });
}

module.exports = {
  requestIdMiddleware,
  createHelmetMiddleware,
  createCorsMiddleware,
  createHttpLoggerMiddleware,
};
