'use strict';

/**
 * Provisionne un véritable utilisateur, un compte et une clé API hachée en PostgreSQL.
 * La clé en clair est affichée une seule fois et n'est jamais stockée.
 *
 * Usage :
 *   PROVISION_EMAIL=client@exemple.fr PROVISION_NAME="Société X" node scripts/create-account.js
 */
require('dotenv').config({ quiet: true });
const { loadConfig } = require('../src/config/env');
const { createPool } = require('../src/database/pool');
const { UsersRepository } = require('../src/database/repositories/usersRepo');

async function main() {
  const email = process.env.PROVISION_EMAIL;
  const accountName = process.env.PROVISION_NAME || 'Compte principal';
  const keyMode = process.env.PROVISION_KEY_MODE === 'test' ? 'test' : 'live';

  if (!email) {
    console.error("Variable d'environnement PROVISION_EMAIL requise.");
    process.exit(1);
  }

  const config = loadConfig();
  if (!config.DATABASE_URL || !config.API_KEY_PEPPER) {
    console.error('DATABASE_URL et API_KEY_PEPPER sont requis.');
    process.exit(1);
  }

  const pool = createPool(config);
  try {
    const usersRepo = new UsersRepository(pool, config.API_KEY_PEPPER);
    const created = await usersRepo.createUserWithAccountAndApiKey({
      email,
      accountName,
      keyMode,
      ...(config.isBusiness ? { scopes: ['company:read'] } : {}),
    });

    console.log('Compte créé avec succès :');
    console.log(`  - user_id    : ${created.userId}`);
    console.log(`  - account_id : ${created.accountId}`);
    console.log(`  - key_prefix : ${created.keyPrefix}`);
    console.log(`  - api_key    : ${created.apiKey} (à sauvegarder maintenant, affichée une seule fois)`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Échec du provisionnement :', err.message);
  process.exit(1);
});
