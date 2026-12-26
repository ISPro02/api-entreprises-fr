'use strict';

const { readFileSync } = require('node:fs');

function businessMode(env) {
  const edition = env.API_EDITION ?? 'cloud';
  if (!['business', 'cloud'].includes(edition)) throw new Error('Invalid API_EDITION.');
  if (edition === 'cloud') {
    if (env.BUSINESS_DB_PASSWORD_FILE) throw new Error('Business socket requires API_EDITION=business.');
    return false;
  }
  const credentials = [
    'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_CREDIT_PACKS_JSON',
    'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'X402_PAY_TO', 'WALLET_ADDRESS',
    'X_PAYMENT', 'MCP_EVM_PRIVATE_KEY', 'MCP_ALLOWED_PAY_TO',
  ];
  if (credentials.some((key) => env[key]) || env.MCP_ALLOW_AUTO_PAY === 'true') {
    throw new Error('Remove all payment credentials before starting Business.');
  }
  if (env.BUSINESS_DB_PASSWORD_FILE && (env.DATABASE_URL || env.DATABASE_URL_FILE)) {
    throw new Error('Choose one Business database connection.');
  }
  return true;
}

function readSecret(path) {
  try {
    const value = readFileSync(path, 'utf8').trim();
    if (value && !/[\r\n\0]/.test(value)) return value;
  } catch {
    // Paths and values must stay out of startup logs.
  }
  throw new Error('Missing or invalid secret file.');
}

function resolveFiles(env, names) {
  const resolved = { ...env };
  for (const name of names) {
    const path = env[name + '_FILE'];
    if (!path) continue;
    if (env[name]) throw new Error('Provide either ' + name + ' or its file.');
    resolved[name] = readSecret(path);
  }
  return resolved;
}

module.exports = { businessMode, readSecret, resolveFiles };
