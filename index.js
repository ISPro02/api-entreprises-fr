'use strict';

/**
 * Point d'entrée racine conservé pour compatibilité ascendante (`npm start`, Render).
 * Toute l'architecture modulaire se trouve dans `src/`.
 */
const { startServer } = require('./src/server');
const { createApp } = require('./src/app');

if (require.main === module) {
  startServer();
}

module.exports = {
  createApp,
  startServer,
};
