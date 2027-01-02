'use strict';

const { Pool } = require('pg');
const { readSecret } = require('../config/business');

/**
 * Crée un pool de connexions PostgreSQL configuré pour la production managée.
 *
 * @param {object} config
 * @param {string} config.DATABASE_URL
 * @param {boolean} [config.DATABASE_SSL=false]
 * @param {number} [config.DATABASE_POOL_MAX=10]
 * @param {import('pino').Logger} [logger]
 * @returns {Pool}
 */
function connectionOptions(config) {
  if (config.isBusiness && config.BUSINESS_DB_PASSWORD_FILE) {
    return {
      host: '/var/run/postgresql', port: 5432, database: 'entreprises', user: 'business_reader',
      password: readSecret(config.BUSINESS_DB_PASSWORD_FILE), ssl: false,
    };
  }
  if (!config.DATABASE_URL) {
    throw new Error('DATABASE_URL est requis pour initialiser le pool PostgreSQL.');
  }

  let url;
  try {
    url = new URL(config.DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error();
  } catch {
    throw new Error('DATABASE_URL PostgreSQL invalide.');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const secure = config.isProduction || !local || config.DATABASE_SSL === true;
  if (secure) {
    // pg connection-string SSL parameters can replace the explicit TLS object.
    // Accept Neon require/verify settings but always verify hostname and CA.
    for (const [name, value] of url.searchParams) {
      if (name === 'sslmode' && ['require', 'verify-ca', 'verify-full'].includes(value)) continue;
      if (/^(ssl|uselibpqcompat|host$|hostaddr$|connectionstring$)/i.test(name)) {
        throw new Error('Paramètre PostgreSQL incompatible avec TLS vérifié.');
      }
    }
    url.searchParams.delete('sslmode');
  }

  return { connectionString: url.toString(), ssl: secure ? { rejectUnauthorized: true } : undefined };
}

function createPool(config, logger) {
  const pool = new Pool({
    ...connectionOptions(config),
    max: config.DATABASE_POOL_MAX || 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  });

  pool.on('error', (err) => {
    if (logger) {
      logger.error({ code: err.code }, 'Erreur pool PostgreSQL');
    }
  });

  return pool;
}

/**
 * Exécute un callback à l'intérieur d'une transaction SQL atomique.
 * Gère automatiquement BEGIN / COMMIT / ROLLBACK et la libération du client.
 *
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignorer si la connexion est déjà fermée
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  createPool,
  withTransaction,
};
