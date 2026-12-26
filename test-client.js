'use strict';

/**
 * Smoke test rapide de compatibilité (sort avec un code d'erreur non nul en cas d'échec).
 * Pour la suite complète automatisée et hermétique, exécutez : `npm test`.
 */
const assert = require('assert');
const { createApp } = require('./src/app');
const { createMcpServerInstance } = require('./src/mcp/server');

async function runSmokeTests() {
  const { app, close } = createApp({
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      NETWORK: 'base-sepolia',
      X402_PAY_TO: '0x000000000000000000000000000000000000dEaD',
      PRICE_USDC: '0.15',
      PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
    },
    syncFacilitatorOnStart: false,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let failures = 0;

  try {
    const resHealth = await fetch(`${baseUrl}/health`);
    assert.strictEqual(resHealth.status, 200, 'GET /health doit retourner 200');
    process.stdout.write('✔ GET /health -> 200\n');

    const resRoot = await fetch(`${baseUrl}/`);
    assert.strictEqual(resRoot.status, 200, 'GET / doit retourner 200');
    process.stdout.write('✔ GET / -> 200\n');

    const resBad = await fetch(`${baseUrl}/api/company`);
    assert.strictEqual(resBad.status, 400, 'GET /api/company sans q doit retourner 400');
    process.stdout.write('✔ GET /api/company (sans q) -> 400\n');

    const { verifyAnnotations, searchPreviewAnnotations } = createMcpServerInstance({
      env: { API_BASE_URL: baseUrl, MCP_ALLOW_HTTP_LOCALHOST: 'true' },
    });
    assert.strictEqual(searchPreviewAnnotations.readOnlyHint, true);
    assert.strictEqual(verifyAnnotations.openWorldHint, true);
    process.stdout.write('✔ Serveur MCP initialisé (mode manuel sans signature par défaut)\n');
  } catch (err) {
    failures += 1;
    console.error('✖ Échec smoke test :', err.message);
  } finally {
    server.close();
    await close();
  }

  if (failures > 0) {
    process.exit(1);
  }
}

runSmokeTests();
