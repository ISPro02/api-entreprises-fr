'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/**
 * Exécute les migrations SQL versionnées dans l'ordre alphabétique.
 * Chaque migration s'exécute dans sa propre transaction SQL pour garantir
 * l'atomicité et la traçabilité.
 *
 * @param {import('pg').Pool} pool
 * @param {object} [options]
 * @param {string} [options.migrationsDir]
 * @param {boolean} [options.useAdvisoryLock=true]
 * @param {import('pino').Logger} [options.logger]
 * @returns {Promise<{ applied: string[], skipped: string[] }>}
 */
async function runMigrations(pool, options = {}) {
  const {
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    useAdvisoryLock = true,
    logger = null,
  } = options;

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+_[a-zA-Z0-9_-]+\.sql$/.test(f))
    .sort();

  const client = await pool.connect();
  const applied = [];
  const skipped = [];
  const LOCK_ID = 42024001; // Identifiant stable pour pg_advisory_lock

  try {
    if (useAdvisoryLock) {
      await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existingRes = await client.query('SELECT version FROM schema_migrations');
    const existing = new Set(existingRes.rows.map((r) => r.version));

    for (const file of files) {
      if (existing.has(file)) {
        skipped.push(file);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        if (logger) logger.info({ migration: file }, 'Migration PostgreSQL appliquée');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Échec de la migration ${file} : ${err.message}`, { cause: err });
      }
    }

    return { applied, skipped };
  } finally {
    if (useAdvisoryLock) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
      } catch {
        // Ignorer si la connexion est perdue
      }
    }
    client.release();
  }
}

module.exports = {
  runMigrations,
  DEFAULT_MIGRATIONS_DIR,
};
