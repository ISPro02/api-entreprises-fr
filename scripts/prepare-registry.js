'use strict';

const { writeFileSync } = require('node:fs');
const { isIP } = require('node:net');
const assert = require('node:assert/strict');
const { version } = require('../package.json');

async function prepare() {
  const fixture = process.argv[2] === '--fixture';
  const url = new URL(fixture ? 'https://mcp.example.invalid/mcp' : process.env.MCP_PUBLIC_URL);
  const key = process.env.MCP_PROBE_KEY;
  if (!fixture) {
    assert.ok(url.protocol === 'https:' && url.pathname === '/mcp' &&
      url.href === url.origin + '/mcp' && !url.port && url.hostname.includes('.') &&
      !isIP(url.hostname) && !url.hostname.startsWith('[') &&
      !/\.(invalid|test|localhost|local|internal|example)$/.test(url.hostname));
    assert.ok(url.origin === process.env.MCP_APPROVED_ORIGIN && key);
    const post = (body, authenticated = true) => fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        ...(authenticated ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
    const init = { id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'release-check', version },
    } };
    assert.equal((await post(init, false)).status, 401);
    const response = await post(init);
    assert.equal(response.status, 200);
    const hello = (await response.json()).result;
    assert.equal(hello.serverInfo.name, 'mcp-entreprises-fr');
    assert.equal(hello.serverInfo.version, version);
    assert.equal(hello.protocolVersion, init.params.protocolVersion);
    assert.equal((await post({ method: 'notifications/initialized' })).status, 202);
    const list = await post({ id: 2, method: 'tools/list', params: {} });
    assert.equal(list.status, 200);
    const tools = (await list.json()).result.tools;
    assert.deepEqual(tools.map(t => t.name).sort(), ['search_french_companies', 'verify_french_company']);
  }
  const manifest = {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.ispro02/mcp-entreprises-fr', version,
    description: 'Search French companies and retrieve public company records with prepaid API credits.',
    repository: { url: 'https://github.com/ISPro02/api-entreprises-fr', source: 'github' },
    remotes: [{ type: 'streamable-http', url: url.href,
      headers: [{ name: 'X-API-Key', description: 'Company API key with company:read scope',
        isRequired: true, isSecret: true }] }],
  };
  writeFileSync(fixture ? 'server.fixture.json' : 'server.json',
    JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
}

prepare().catch(() => {
  console.error('MCP endpoint check or manifest creation failed. Check URL, credentials and output path.');
  process.exitCode = 1;
});
