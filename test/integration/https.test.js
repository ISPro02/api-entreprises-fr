'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../../src/app');
const { UsersRepository } = require('../../src/database/repositories/usersRepo');
const { CreditsRepository } = require('../../src/database/repositories/creditsRepo');
const { createTestDatabase } = require('../helpers/testDb');
const { DANONE_RECORD, makeJsonResponse } = require('../helpers/fixtures');

for (const edition of ['cloud', 'business']) {
  it('runs certificate-verified HTTPS MCP and REST with PostgreSQL for ' + edition, {
    timeout: 30000,
  }, (t) => checkTransport(t, edition));
}

async function checkTransport(t, edition) {
  const business = edition === 'business';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore', timeout: 10000 });
  const cert = fs.readFileSync(path.join(dir, 'cert.pem'));
  const db = await createTestDatabase();
  t.after(() => db.close());
  const pepper = randomBytes(32).toString('hex');
  const usersRepo = new UsersRepository(db.pool, pepper);
  const creditsRepo = new CreditsRepository(db.pool);
  const { apiKey, accountId } = await usersRepo.createUserWithAccountAndApiKey({
    email: 'tls@example.invalid', keyMode: 'test', scopes: ['company:read', 'account:read'],
  });
  const restricted = await usersRepo.createUserWithAccountAndApiKey({
    email: 'restricted@example.invalid', keyMode: 'test', scopes: ['account:read'],
  });
  if (!business) await creditsRepo.applyEntry({ accountId, delta: 1, entryType: 'grant',
    referenceType: 'test', referenceId: 'https', idempotencyKey: 'grant:https' });
  const origin = 'https://trusted.example.invalid';
  const { app } = createApp({
    env: { NODE_ENV: 'test', API_EDITION: edition, LOG_LEVEL: 'silent', NETWORK: 'base-sepolia',
      X402_PAY_TO: business ? undefined : '0x1111111111111111111111111111111111111111',
      PUBLIC_BASE_URL: 'https://127.0.0.1', CORS_ALLOWED_ORIGINS: origin,
      API_KEY_PEPPER: pepper, MCP_HTTP_ENABLED: 'true' },
    pool: db.pool, usersRepo, creditsRepo, syncFacilitatorOnStart: false,
    fetchImpl: async () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 }),
  });
  const server = https.createServer({ cert, key: fs.readFileSync(path.join(dir, 'key.pem')),
    minVersion: 'TLSv1.2' }, app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  function send(method, route, headers = {}, body, ca = cert) {
    return new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: server.address().port,
        method, path: route, headers, ca, rejectUnauthorized: true, agent: false,
        timeout: 5000 }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
      });
      req.on('timeout', () => req.destroy(new Error('HTTPS timeout')));
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }

  await assert.rejects(send('GET', '/health', {}, null, []),
    error => ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(error.code));
  assert.equal((await send('GET', '/ready')).status, 200);
  const preflight = await send('OPTIONS', '/mcp', { Origin: origin,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type,x-api-key,mcp-protocol-version' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], origin);
  assert.match(preflight.headers['access-control-allow-headers'], /mcp-protocol-version/i);
  if (business) {
    assert.doesNotMatch(preflight.headers['access-control-allow-headers'], /payment/i);
    assert.doesNotMatch(preflight.headers['access-control-expose-headers'] || '', /payment|credits/i);
  }
  const protocolVersion = '2025-03-26';
  const auth = { 'X-API-Key': apiKey };
  const rpc = (message, credentials = auth) => send('POST', '/mcp', {
    Origin: origin, Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json', 'MCP-Protocol-Version': protocolVersion, ...credentials,
  }, { jsonrpc: '2.0', ...message });
  const init = { id: 1, method: 'initialize', params: { protocolVersion, capabilities: {},
    clientInfo: { name: 'tls-probe', version: '1' } } };
  assert.equal((await rpc(init, {})).status, 401);
  assert.equal((await rpc(init, { 'X-API-Key': restricted.apiKey })).status, 403);
  assert.equal((await rpc(init, { ...auth, Origin: 'https://other.invalid' })).status, 403);
  const hello = await rpc(init);
  assert.equal(hello.status, 200);
  assert.equal(JSON.parse(hello.data).result.protocolVersion, protocolVersion);
  assert.equal((await rpc({ method: 'notifications/initialized' })).status, 202);
  const list = await rpc({ id: 2, method: 'tools/list', params: {} });
  assert.equal(JSON.parse(list.data).result.tools.length, 2);
  const paid = await rpc({ id: 3, method: 'tools/call',
    params: { name: 'verify_french_company', arguments: { query: '552032534' } } });
  assert.match(paid.data, /552032534/);
  assert.match(paid.headers['cache-control'], /no-store/);
  const balance = await send('GET', '/api/account/credits', auth);
  if (business) {
    assert.equal(balance.status, 404);
    assert.equal((await send('GET', '/api/companies/search?q=danone')).status, 401);
    const lookup = await send('GET', '/api/company?q=552032534', auth);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.headers['x-payment-method'], undefined);
    assert.match(lookup.data, /552032534/);
    assert.equal((await db.pool.query('SELECT id FROM credit_ledger')).rows.length, 0);
    return;
  }
  assert.equal(JSON.parse(balance.data).credits, 0);
  assert.match(balance.headers['cache-control'], /no-store/);
  const denied = await send('GET', '/api/company?q=552032534', auth);
  assert.equal(denied.status, 402);
  assert.match(denied.headers['cache-control'], /no-store/);
  assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
}
