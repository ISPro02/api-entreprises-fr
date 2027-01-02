'use strict';

const pino = require('pino');

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["x-payment"]',
  'req.headers["payment-signature"]',
  'req.headers["stripe-signature"]',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers["x-api-key"]',
  'headers["x-payment"]',
  'headers["payment-signature"]',
  'headers["stripe-signature"]',
  '*.privateKey',
  '*.apiKey',
  '*.apiKeySecret',
  '*.secret',
  '*.token',
  '*.EVM_PRIVATE_KEY',
  '*.STRIPE_SECRET_KEY',
  '*.STRIPE_WEBHOOK_SECRET',
  '*.CDP_API_KEY_SECRET',
  '*.API_KEY_PEPPER',
  '*.DATABASE_URL',
];

/**
 * Crée un logger structuré Pino configuré pour masquer automatiquement tout secret
 * ou en-tête de paiement sensible.
 *
 * @param {object} [options]
 * @param {string} [options.level='info']
 * @param {boolean} [options.destinationStderr=false] - Obligatoire pour MCP Stdio !
 * @returns {import('pino').Logger}
 */
function createLogger(options = {}) {
  const { level = 'info', destinationStderr = false } = options;
  const destination = destinationStderr ? pino.destination(2) : undefined;

  return pino(
    {
      level,
      base: {
        service: 'api-entreprises-fr',
      },
      redact: {
        paths: REDACT_PATHS,
        censor: '[REDACTED]',
      },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination
  );
}

module.exports = {
  createLogger,
  REDACT_PATHS,
};
