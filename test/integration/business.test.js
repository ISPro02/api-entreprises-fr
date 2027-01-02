'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { createApp } = require('../../src/app');
const { loadConfig } = require('../../src/config/env');
const { InseeProvider } = require('../../src/providers/inseeProvider');
const { UsersRepository } = require('../../src/database/repositories/usersRepo');
const { createMcpServerInstance, loadMcpConfig } = require('../../src/mcp/server');
const { createTestDatabase } = require('../helpers/testDb');
const { DANONE_RECORD, makeJsonResponse } = require('../helpers/fixtures');

const env = {
  API_EDITION: 'business', NODE_ENV: 'production', LOG_LEVEL: 'silent',
  API_KEY_PEPPER: 'b'.repeat(64), MCP_HTTP_ENABLED: 'true',
};
const fixture = () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 });

test('Business fails closed on mixed configuration, missing storage and ambiguous secrets', (t) => {
  assert.equal(loadConfig({}).isBusiness, false);
  assert.throws(() => loadConfig({ API_EDITION: 'typo' }), /API_EDITION/);
  assert.throws(() => createApp({ env }), /PostgreSQL/);
  assert.throws(() => loadConfig({ ...env, API_KEY_PEPPER: '' }), /PEPPER/);
  assert.throws(() => loadConfig({ ...env, PUBLIC_BASE_URL: 'http://example.org' }), /HTTPS/);
  for (const key of ['CDP_API_KEY_SECRET', 'STRIPE_SECRET_KEY', 'MCP_EVM_PRIVATE_KEY', 'X402_PAY_TO']) {
    assert.throws(() => loadConfig({ ...env, [key]: 'sensitive' }), /Remove all payment/);
  }
  const dir = fs.mkdtempSync(tmpdir() + '/business-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = dir + '/pepper';
  fs.writeFileSync(file, env.API_KEY_PEPPER + '\n', { mode: 0o600 });
  assert.throws(() => loadConfig({ ...env, API_KEY_PEPPER_FILE: file }), /either/);
  const fromFile = { ...env, API_KEY_PEPPER: undefined, API_KEY_PEPPER_FILE: file };
  assert.equal(loadConfig(fromFile).API_KEY_PEPPER, env.API_KEY_PEPPER);
  fs.unlinkSync(file);
  assert.throws(() => loadConfig(fromFile), { message: 'Missing or invalid secret file.' });
});

test('Business REST and HTTP MCP share read authorization, revocation and no billing', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const users = new UsersRepository(db.pool, env.API_KEY_PEPPER);
  const reader = await users.createUserWithAccountAndApiKey({ email: 'reader@example.invalid', scopes: ['company:read'] });
  const denied = await users.createUserWithAccountAndApiKey({ email: 'other@example.invalid', scopes: ['billing:write'] });
  const { app } = createApp({ env, pool: db.pool, fetchImpl: async (url, opts) => {
    assert.equal(new URL(url).hostname, 'recherche-entreprises.api.gouv.fr');
    assert.ok(!JSON.stringify(opts).includes(reader.apiKey));
    return fixture();
  } });
  const http = request(app);
  const mcp = (key) => http.post('/mcp').set('Accept', 'application/json, text/event-stream')
    .set('X-API-Key', key).send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'verify_french_company', arguments: { query: DANONE_RECORD.siren } } });
  const lookup = '/api/company?q=' + DANONE_RECORD.siren;
  const preview = '/api/companies/search?q=danone';
  assert.equal((await http.get('/').expect(200)).body.edition, 'business');
  assert.deepEqual((await http.get('/ready').expect(200)).body.checks, { database: 'ok' });
  for (const path of ['/api/pricing', '/api/account/transactions', '/api/account/credits']) {
    await http.get(path).set('X-API-Key', reader.apiKey).expect(404);
  }
  for (const path of ['/api/stripe/webhook', '/api/stripe/checkout']) {
    await http.post(path).set('X-API-Key', reader.apiKey).expect(404);
  }
  for (const path of [lookup, preview]) {
    await http.get(path).expect(401);
    await http.get(path).set('X-API-Key', denied.apiKey).expect(403);
    await http.get(path).set('X-Payment', 'unused').set('X-API-Key', reader.apiKey).expect(400);
    const res = await http.get(path).set('X-API-Key', reader.apiKey).expect(200);
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(res.headers['x-payment-method'], undefined);
    assert.equal(res.headers['x-credits-remaining'], undefined);
    assert.match(res.text, /552032534/);
  }
  await mcp(denied.apiKey).expect(403);
  const replies = await Promise.all(Array.from({ length: 4 }, () => mcp(reader.apiKey).expect(200)));
  for (const res of replies) assert.match(res.text, /552032534/);
  for (const table of ['credit_ledger', 'payment_transactions', 'x402_transactions']) {
    assert.equal((await db.pool.query('SELECT * FROM ' + table)).rows.length, 0);
  }
  await db.pool.query("UPDATE api_keys SET status='revoked' WHERE id=$1", [reader.apiKeyId]);
  await http.get(lookup).set('X-API-Key', reader.apiKey).expect(401);
  await mcp(reader.apiKey).expect(401);
});

test('Business stdio uses a key on both tools and never follows a payment challenge', async () => {
  const base = { API_EDITION: 'business', API_BASE_URL: 'https://business.example.org' };
  assert.throws(() => loadMcpConfig(base), /API_KEY/);
  assert.throws(() => loadMcpConfig({ ...base, API_KEY: 'test', MCP_ALLOW_AUTO_PAY: 'true' }), /payment/);
  const seen = [];
  const client = createMcpServerInstance({ env: { ...base, API_KEY: 'test' },
    fetchImpl: async (url, opts) => {
      seen.push([new URL(url).pathname, opts.headers['X-API-Key']]);
      return makeJsonResponse({}, url.includes('/company?') ? 402 : 200);
    } });
  assert.equal(client.verifyAnnotations.readOnlyHint, true);
  await client.searchFrenchCompanies({ query: 'Danone' });
  const response = await client.verifyFrenchCompany({ query: DANONE_RECORD.siren });
  assert.equal(response.isError, true);
  assert.doesNotMatch(JSON.stringify(response), /x402|stripe/i);
  assert.deepEqual(seen, [['/api/companies/search', 'test'], ['/api/company', 'test']]);
});

test('Business caps concurrent upstream requests in a rolling second', async () => {
  let now = 0;
  let calls = 0;
  const provider = new InseeProvider({ requestsPerSecond: 7, now: () => now,
    fetchImpl: async () => { calls++; return fixture(); } });
  const burst = await Promise.allSettled(Array.from({ length: 12 }, () => provider.search('Danone')));
  assert.equal(burst.filter((x) => x.status === 'fulfilled').length, 7);
  assert.equal(calls, 7);
  now = 999;
  await assert.rejects(provider.search('Danone'), { statusCode: 503 });
  now = 1000;
  await provider.search('Danone');
  assert.equal(calls, 8);
});
