'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMcpServerInstance } = require('../../src/mcp/server');

const marker = 'synthetic-sensitive-value-for-regression';
const env = { API_BASE_URL: 'https://example.test', MCP_ALLOWED_NETWORK: 'eip155:84532' };

for (const mode of ['http', 'exception']) {
  test('MCP redacts upstream ' + mode + ' errors in both tools', async () => {
    const logs = [];
    const logger = {
      error: (...args) => logs.push(args),
      warn: (...args) => logs.push(args),
    };
    const instance = createMcpServerInstance({
      env,
      logger,
      fetchImpl: async () => {
        if (mode === 'exception') throw new Error(marker);
        return new Response(marker, { status: 500 });
      },
    });
    try {
      for (const handler of [instance.verifyFrenchCompany, instance.searchFrenchCompanies]) {
        const result = await handler({ query: '123456789' });
        assert.equal(result.isError, true);
        assert.equal(JSON.stringify(result).includes(marker), false);
      }
      assert.equal(JSON.stringify(logs).includes(marker), false);
    } finally {
      await instance.server.close();
    }
  });
}
