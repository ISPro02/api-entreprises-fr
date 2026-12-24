#!/usr/bin/env node
'use strict';

/**
 * Point d'entrée exécutable du serveur MCP (`bin: mcp-entreprises-fr`).
 * Aucune sortie stdout parasite : toute journalisation est redirigée sur stderr.
 */
const { startMcpServer, createMcpServerInstance } = require('./src/mcp/server');

if (require.main === module) {
  startMcpServer().catch((err) => {
    console.error('[mcp-entreprises-fr] Erreur fatale au démarrage:', err.message);
    process.exit(1);
  });
}

module.exports = {
  startMcpServer,
  createMcpServerInstance,
};
