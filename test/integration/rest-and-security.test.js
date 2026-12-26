'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../../src/app');
const { createTestDatabase } = require('../helpers/testDb');
const { UsersRepository } = require('../../src/database/repositories/usersRepo');
const { CreditsRepository } = require('../../src/database/repositories/creditsRepo');
const { DANONE_RECORD, makeJsonResponse } = require('../helpers/fixtures');

const TEST_PEPPER = 'test-pepper-secret-minimum-32-characters-long';

describe('REST Integration & Security', () => {
  let dbCtx;
  let appCtx;
  let apiKey;
  let accountId;
  let creditsRepo;
  let upstreamBehavior;

  beforeEach(async () => {
    dbCtx = await createTestDatabase();
    const usersRepo = new UsersRepository(dbCtx.pool, TEST_PEPPER);
    creditsRepo = new CreditsRepository(dbCtx.pool);
    const created = await usersRepo.createUserWithAccountAndApiKey({
      email: 'client@test.local',
      keyMode: 'test',
    });
    apiKey = created.apiKey;
    accountId = created.accountId;

    upstreamBehavior = async () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 });

    appCtx = createApp({
      env: {
        NODE_ENV: 'test',
        MCP_HTTP_ENABLED: 'true',
        LOG_LEVEL: 'silent',
        NETWORK: 'base-sepolia',
        X402_PAY_TO: '0x000000000000000000000000000000000000dEaD',
        PRICE_USDC: '0.15',
        PUBLIC_BASE_URL: 'https://api.test.local',
        API_KEY_PEPPER: TEST_PEPPER,
        RATE_LIMIT_GLOBAL_MAX: '50',
        RATE_LIMIT_COMPANY_MAX: '20',
      },
      pool: dbCtx.pool,
      usersRepo,
      creditsRepo,
      fetchImpl: (...args) => upstreamBehavior(...args),
      syncFacilitatorOnStart: false,
    });
  });

  function rpc(method, params, key = apiKey) {
    return request(appCtx.app).post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', 'Bearer ' + key)
      .send({ jsonrpc: '2.0', id: 1, method, params });
  }

  async function grantOne() {
    await creditsRepo.applyEntry({
      accountId, delta: 1, entryType: 'grant', referenceType: 'test',
      referenceId: 'one', idempotencyKey: 'test:one',
    });
  }

  it('keeps correlation IDs separate from the credit ledger', async () => {
    await grantOne();
    const lookup = () => request(appCtx.app).get('/api/company?q=552032534')
      .set('X-API-Key', apiKey).set('X-Request-Id', 'same-correlation');
    await lookup().expect(200);
    await lookup().expect(402);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
  });

  it('initializes stateless MCP and lists both tools with accurate billing hints', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ci', version: '1' },
    }).expect(200);
    assert.equal(init.body.result.serverInfo.name, 'mcp-entreprises-fr');
    assert.equal(init.headers['mcp-session-id'], undefined);
    const list = await rpc('tools/list', {}).expect(200);
    assert.equal(list.body.result.tools.length, 2);
    const paid = list.body.result.tools.find(t => t.name === 'verify_french_company');
    assert.equal(paid.annotations.readOnlyHint, false);
    assert.equal(paid.annotations.idempotentHint, false);
  });

  it('rejects invalid credentials, origins, sessions, extra arguments and large bodies', async () => {
    await rpc('tools/list', {}, 'invalid').expect(401);
    await rpc('tools/list', {}).set('Origin', 'https://untrusted.invalid').expect(403);
    await rpc('tools/list', {}).set('Mcp-Session-Id', 'foreign').expect(400);
    await rpc('tools/call', { name: 'verify_french_company',
      arguments: { query: 'Danone', wallet: 'forbidden' } }).expect(400);
    await rpc('tools/list', { data: 'a'.repeat(17000) }).expect(413);
    await request(appCtx.app).get('/mcp').expect(405);
  });

  it('isolates concurrent MCP callers and enforces the same balance as REST', async () => {
    await grantOne();
    const other = await new UsersRepository(dbCtx.pool, TEST_PEPPER)
      .createUserWithAccountAndApiKey({ email: 'other@test.local', keyMode: 'test' });
    const call = (key) => rpc('tools/call', {
      name: 'verify_french_company', arguments: { query: '552032534' },
    }, key).expect(200);
    const [paid, denied] = await Promise.all([call(apiKey), call(other.apiKey)]);
    assert.ok(paid.body.result.content[0].text.includes('552032534'));
    assert.equal(denied.body.result.isError, true);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
    assert.equal(await creditsRepo.computeLedgerBalance(other.accountId), 0);
    await request(appCtx.app).get('/api/company?q=552032534').set('X-API-Key', apiKey).expect(402);
  });

  it('limits concurrent tool calls per account and releases capacity', async () => {
    let release;
    let markFull;
    const pending = new Promise(resolve => { release = resolve; });
    const full = new Promise(resolve => { markFull = resolve; });
    let started = 0;
    upstreamBehavior = async () => {
      if (++started === 4) markFull();
      await pending;
      return makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 });
    };
    const call = (i) => rpc('tools/call', {
      name: 'search_french_companies', arguments: { query: 'Company' + i },
    }).timeout(8000);
    const burst = Promise.all([1, 2, 3, 4].map(i => call(i).expect(200)));
    let timeout;
    try {
      await Promise.race([full, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Missing parallel requests')), 4000);
      })]);
      await call(5).expect(429);
      assert.equal(started, 4);
    } finally {
      clearTimeout(timeout);
      release();
      await burst;
    }
    await call(6).expect(200);
    assert.equal(started, 5);
  });

  it('compensates a failed MCP lookup and redacts upstream errors', async () => {
    await grantOne();
    upstreamBehavior = async () => new Response('private-upstream-detail', { status: 503 });
    const attempt = await rpc('tools/call', {
      name: 'verify_french_company', arguments: { query: '552032534' },
    }).expect(200);
    assert.equal(attempt.body.result.isError, true);
    assert.ok(!JSON.stringify(attempt.body).includes('private-upstream-detail'));
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 1);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 1);
  });

  for (const outage of ['before commit', 'after commit', 'persistent']) {
    it('reconciles REST compensation under a database outage: ' + outage, async () => {
      await grantOne();
      upstreamBehavior = async () => new Response('unavailable', { status: 503 });
      const refund = creditsRepo.refundFailedUsage.bind(creditsRepo);
      const ids = [];
      creditsRepo.refundFailedUsage = async operation => {
        ids.push(operation.requestId);
        if (outage === 'persistent' || ids.length === 1) {
          if (outage === 'after commit') await refund(operation);
          throw new Error('private database detail');
        }
        return refund(operation);
      };
      const response = await request(appCtx.app).get('/api/company?q=552032534')
        .set('X-API-Key', apiKey).set('X-Request-Id', 'customer-correlation').expect(502);
      assert.equal(ids.length, 2);
      assert.equal(ids[0], ids[1]);
      assert.notEqual(ids[0], 'customer-correlation');
      assert.ok(!response.text.includes('private database detail'));
      const unresolved = outage === 'persistent';
      assert.equal(response.headers['x-refund-review'], unresolved ? ids[0] : undefined);
      const entries = await creditsRepo.listLedger(accountId);
      assert.equal(entries.filter(e => e.entry_type === 'refund').length, unresolved ? 0 : 1);
      assert.equal(await creditsRepo.computeLedgerBalance(accountId), unresolved ? 0 : 1);
      assert.equal((await creditsRepo.getBalance(accountId)).balance, unresolved ? 0 : 1);
    });
  }

  it('only charges canonical GET requests with a single payment method', async () => {
    await grantOne();
    const url = '/api/company?q=552032534';
    let calls = 0;
    upstreamBehavior = async () => {
      calls++;
      return makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 });
    };
    await request(appCtx.app).head(url).set('X-API-Key', apiKey).expect(405);
    for (const route of ['/api/company/', '/API/COMPANY']) {
      await request(appCtx.app).get(route + '?q=552032534').set('X-API-Key', apiKey).expect(404);
    }
    await request(appCtx.app).get(url).set('X-API-Key', apiKey)
      .set('Authorization', 'Bearer another').expect(401);
    await request(appCtx.app).get(url).set('Authorization', 'invalid').expect(401);
    await request(appCtx.app).get(url).set('X-API-Key', apiKey)
      .set('Payment-Signature', 'test').expect(400);
    assert.equal(calls, 0);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 1);
    await request(appCtx.app).get(url).set('Authorization', 'Bearer ' + apiKey).expect(200);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
  });

  it('applies revocation and expiry to both REST and MCP on the next request', async () => {
    await grantOne();
    for (const status of ['revoked', 'active']) {
      await dbCtx.pool.query(
        'UPDATE api_keys SET status = $1, expires_at = $2 WHERE account_id = $3',
        [status, status === 'active' ? new Date(0) : null, accountId]);
      await request(appCtx.app).get('/api/company?q=552032534').set('X-API-Key', apiKey).expect(401);
      await rpc('tools/list', {}).expect(401);
    }
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 1);
  });

  afterEach(async () => {
    await dbCtx.close();
  });

  it('expose les routes gratuites /health, /ready, / et /api/pricing avec en-têtes Helmet', async () => {
    const h = await request(appCtx.app).get('/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.status, 'ok');
    assert.equal(h.headers['x-powered-by'], undefined);
    assert.equal(h.headers['x-content-type-options'], 'nosniff');
    assert.ok(h.headers['x-request-id']);

    const r = await request(appCtx.app).get('/ready');
    assert.equal(r.status, 200);
    assert.equal(r.body.checks.database, 'ok');

    const root = await request(appCtx.app).get('/');
    assert.equal(root.status, 200);
    assert.equal(root.body.network_caip2, 'eip155:84532');

    const pricing = await request(appCtx.app).get('/api/pricing');
    assert.equal(pricing.status, 200);
    assert.equal(pricing.body.pricing.x402.amountAtomic, '150000');
  });

  it('valide les entrées malformées (400) avant le middleware de paiement x402', async () => {
    const missing = await request(appCtx.app).get('/api/company');
    assert.equal(missing.status, 400);

    const spaces = await request(appCtx.app).get('/api/company?q=%20%20%20');
    assert.equal(spaces.status, 400);

    const tooLong = await request(appCtx.app).get(`/api/company?q=${'a'.repeat(150)}`);
    assert.equal(tooLong.status, 400);

    // Paramètre dupliqué ?q=a&q=b -> Express passe un tableau -> rejeté en 400
    const dup = await request(appCtx.app).get('/api/company?q=552032534&q=443061841');
    assert.equal(dup.status, 400);
  });

  it('protège les comptes privés et rejette les clés API invalides (401)', async () => {
    const noKey = await request(appCtx.app).get('/api/account/credits');
    assert.equal(noKey.status, 401);

    const badKey = await request(appCtx.app)
      .get('/api/company?q=552032534')
      .set('X-API-Key', 'ak_test_invalid_key');
    assert.equal(badKey.status, 401);
  });

  it('facture via crédits API, renvoie X-Credits-Remaining et refuse si solde nul (402)', async () => {
    const emptyRes = await request(appCtx.app)
      .get('/api/company?q=552032534')
      .set('Authorization', `Bearer ${apiKey}`);
    assert.equal(emptyRes.status, 402);

    await creditsRepo.applyEntry({
      accountId,
      delta: 2,
      entryType: 'grant',
      referenceType: 'test',
      referenceId: 'grant-1',
      idempotencyKey: 'test:grant-1',
    });

    const ok = await request(appCtx.app)
      .get('/api/company?q=552032534')
      .set('X-API-Key', apiKey);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.siren, '552032534');
    assert.equal(ok.headers['x-credits-remaining'], '1');
    assert.equal(ok.headers['x-payment-method'], 'credits');

    const creditsRes = await request(appCtx.app)
      .get('/api/account/credits')
      .set('X-API-Key', apiKey);
    assert.equal(creditsRes.status, 200);
    assert.equal(creditsRes.body.credits, 1);
    assert.equal(creditsRes.body.ledger_consistent, true);
  });

  it('recrédite automatiquement si le service amont échoue (502) après débit', async () => {
    await creditsRepo.applyEntry({
      accountId,
      delta: 1,
      entryType: 'grant',
      referenceType: 'test',
      referenceId: 'grant-refund',
      idempotencyKey: 'test:grant-refund',
    });

    upstreamBehavior = async () => new Response('down', { status: 503 });

    const failed = await request(appCtx.app)
      .get('/api/company?q=552032534')
      .set('X-API-Key', apiKey);
    assert.equal(failed.status, 502);

    const credits = await creditsRepo.getBalance(accountId);
    assert.equal(credits.balance, 1);
  });

  it('expose un aperçu gratuit /api/companies/search et applique le rate limiting (429)', async () => {
    const preview = await request(appCtx.app).get('/api/companies/search?q=Danone&limit=3');
    assert.equal(preview.status, 200);
    assert.equal(preview.body.results[0].siren, '552032534');

    const tightApp = createApp({
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        NETWORK: 'base-sepolia',
        RATE_LIMIT_SEARCH_MAX: '2',
        PUBLIC_BASE_URL: 'https://api.test.local',
      },
      fetchImpl: () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 }),
      syncFacilitatorOnStart: false,
    });

    assert.equal((await request(tightApp.app).get('/api/companies/search?q=Danone')).status, 200);
    assert.equal((await request(tightApp.app).get('/api/companies/search?q=Danone')).status, 200);
    const limited = await request(tightApp.app).get('/api/companies/search?q=Danone');
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
  });

  it('renvoie 404 JSON propre sur route inconnue et ne divulgue jamais de stack trace', async () => {
    const unknown = await request(appCtx.app).get('/nonexistent');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'NOT_FOUND');
    assert.equal(unknown.body.stack, undefined);
  });
});
