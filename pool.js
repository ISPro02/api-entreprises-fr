'use strict';

const { Pool } = require('pg');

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
function createPool(config, logger) {
  if (!config.DATABASE_URL) {
    throw new Error('DATABASE_URL est requis pour initialiser le pool PostgreSQL.');
  }

  const pool = new Pool({
    connectionString: config.DATABASE_URL,
    max: config.DATABASE_POOL_MAX || 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    ssl: config.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
  });

  pool.on('error', (err) => {
    if (logger) {
      logger.error({ err: { message: err.message, code: err.code } }, 'Erreur pool PostgreSQL');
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
