'use strict';

/**
 * Utilitaire sécurisé de push GitHub (sans `force: true`, sans token en argument CLI,
 * et interdisant tout push direct vers `main`).
 *
 * Utilisation :
 *   $env:GITHUB_TOKEN="ghp_..."; node push-github.js <nom-de-branche>
 *
 * Recommandation : privilégiez Git CLI avec SSH ou Credential Manager.
 */

const git = require('isomorphic-git');
const http = require('isomorphic-git/http/node');
const fs = require('fs');

async function push() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) {
    console.error('Erreur : définissez la variable GITHUB_TOKEN (jamais en argument CLI).');
    process.exit(1);
  }

  const currentBranch = await git.currentBranch({ fs, dir: '.' });
  const targetBranch = process.argv[2] || currentBranch;

  if (!targetBranch || targetBranch === 'main' || targetBranch === 'master') {
    console.error('Refus de sécurité : le push direct vers main/master est interdit par ce script.');
    process.exit(1);
  }

  console.log(`Envoi fast-forward vers origin/${targetBranch}...`);

  const pushResult = await git.push({
    fs,
    http,
    dir: '.',
    remote: 'origin',
    ref: targetBranch,
    force: false,
    onAuth: () => ({ username: token, password: '' }),
  });

  if (pushResult.ok) {
    console.log(`Branche '${targetBranch}' poussée avec succès.`);
  } else {
    console.error('Le push a été rejeté :', pushResult.error || pushResult);
    process.exit(1);
  }
}

push().catch((err) => {
  console.error('Échec du push :', err.message);
  process.exit(1);
});
