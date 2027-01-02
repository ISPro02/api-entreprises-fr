'use strict';

// Disposable GitHub Actions Postgres only. No external API or payment provider.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');
const request = require('supertest');
const { createApp } = require('../../src/app');
const { runMigrations } = require('../../src/database/migrate');
const { UsersRepository } = require('../../src/database/repositories/usersRepo');
const { CreditsRepository } = require('../../src/database/repositories/creditsRepo');
const { DANONE_RECORD, makeJsonResponse } = require('../helpers/fixtures');

const phase = process.argv[2];
const email = 'load@test.invalid';
const grant = { delta: 64, entryType: 'grant', referenceType: 'test',
  referenceId: 'load-1', idempotencyKey: 'restore:load-1' };

async function exercise(pool, creditsRepo) {
  await runMigrations(pool);
  const pepper = randomBytes(32).toString('hex');
  const usersRepo = new UsersRepository(pool, pepper);
  const { accountId, apiKey } = await usersRepo.createUserWithAccountAndApiKey({
    email, keyMode: 'test', scopes: ['company:read'],
  });
  await creditsRepo.applyEntry({ accountId, ...grant });
  const { app } = createApp({
    env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', NETWORK: 'base-sepolia',
      X402_PAY_TO: '0x1111111111111111111111111111111111111111',
      PUBLIC_BASE_URL: 'https://api.example.invalid', API_KEY_PEPPER: pepper,
      RATE_LIMIT_GLOBAL_MAX: '200', RATE_LIMIT_COMPANY_MAX: '200' },
    pool, usersRepo, creditsRepo, syncFacilitatorOnStart: false,
    fetchImpl: async () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 }),
  });
  const latencies = [];
  const statuses = [];
  const start = performance.now();
  for (let wave = 0; wave < 6; wave++) {
    await Promise.all(Array.from({ length: 16 }, async () => {
      const t = performance.now();
      const res = await request(app).get('/api/company?q=552032534')
        .set('X-API-Key', apiKey).timeout(10000);
      statuses.push(res.status);
      latencies.push(performance.now() - t);
    }));
  }
  assert.equal(statuses.filter(x => x === 200).length, 64);
  assert.equal(statuses.filter(x => x === 402).length, 32);
  latencies.sort((a, b) => a - b);
  console.log('Local REST load', JSON.stringify({ calls: 96, concurrency: 16, paid: 64,
    insufficient: 32, p95Ms: Math.ceil(latencies[91]), elapsedMs: Math.ceil(performance.now() - start) }));
  assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
  await creditsRepo.applyEntry({ accountId, ...grant, delta: 7,
    referenceId: 'load-2', idempotencyKey: 'restore:load-2' });
}

async function main() {
  assert.ok(['seed', 'verify'].includes(phase) && process.env.GITHUB_ACTIONS === 'true');
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'testuser',
    database: phase === 'seed' ? 'entreprises_test' : 'entreprises_restore',
    connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  try {
    const credits = new CreditsRepository(pool);
    if (phase === 'seed') await exercise(pool, credits);
    const { rows } = await pool.query(
      'SELECT a.id FROM accounts a JOIN users u ON a.user_id=u.id WHERE u.email=$1', [email]);
    assert.equal(rows.length, 1);
    const accountId = rows[0].id;
    const entries = await credits.listLedger(accountId, { limit: 100 });
    assert.equal(entries.length, 66);
    assert.equal(entries.filter(e => e.entry_type === 'usage' && Number(e.delta) === -1).length, 64);
    assert.equal((await credits.getBalance(accountId)).balance, 7);
    assert.equal(await credits.computeLedgerBalance(accountId), 7);
    if (phase === 'verify') {
      assert.equal((await runMigrations(pool)).applied.length, 0);
      assert.equal((await credits.applyEntry({ accountId, ...grant })).duplicate, true);
      assert.equal((await credits.getBalance(accountId)).balance, 7);
      assert.equal((await credits.debitCredits({ accountId, requestId: 'restored', amount: 1 })).balance, 6);
      assert.equal(await credits.computeLedgerBalance(accountId), 6);
      console.log('Restored ledger verified: 66 entries, balance 7, duplicate rejected, new debit reconciled');
    }
  } finally {
    await pool.end();
  }
}
main().catch(error => {
  console.error('Local database check failed', phase, error.name, error.code, error.stack?.split('\n').filter(l => l.includes('restore-load.js')).slice(-2));
  process.exitCode = 1;
});
