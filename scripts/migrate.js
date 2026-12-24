'use strict';

require('dotenv').config({ quiet: true });
const { loadConfig } = require('../src/config/env');
const { createLogger } = require('../src/config/logger');
const { createPool } = require('../src/database/pool');
const { runMigrations } = require('../src/database/migrate');

async function main() {
  const config = loadConfig();
  const logger = createLogger({ level: config.LOG_LEVEL });

  if (!config.DATABASE_URL) {
    console.error('DATABASE_URL est requis pour exécuter les migrations PostgreSQL.');
    process.exit(1);
  }

  const pool = createPool(config, logger);
  try {
    const result = await runMigrations(pool, { logger });
    console.log(
      `Migrations terminées : ${result.applied.length} appliquée(s), ${result.skipped.length} déjà à jour.`
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Échec des migrations :', err.message);
  process.exit(1);
});
