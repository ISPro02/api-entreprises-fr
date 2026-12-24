'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createTestDatabase } = require('../helpers/testDb');
const { runMigrations } = require('../../src/database/migrate');
const { UsersRepository } = require('../../src/database/repositories/usersRepo');
const { CreditsRepository } = require('../../src/database/repositories/creditsRepo');
const { PaymentsRepository } = require('../../src/database/repositories/paymentsRepo');

const TEST_PEPPER = 'test-pepper-secret-minimum-32-characters-long';

describe('PostgreSQL Schema, Migrations & Ledger Integrity (pg-mem)', () => {
  let dbCtx;

  beforeEach(async () => {
    dbCtx = await createTestDatabase();
  });

  afterEach(async () => {
    await dbCtx.close();
  });

  it('exécute les migrations de façon idempotente', async () => {
    const secondRun = await runMigrations(dbCtx.pool, { useAdvisoryLock: false });
    assert.equal(secondRun.applied.length, 0);
    assert.equal(secondRun.skipped.length, 2);
  });

  it('enforce les contraintes SQL UNIQUE et CHECK (solde >= 0)', async () => {
    const usersRepo = new UsersRepository(dbCtx.pool, TEST_PEPPER);
    const created = await usersRepo.createUserWithAccountAndApiKey({ email: 'u1@test.local' });

    await assert.rejects(() =>
      usersRepo.createUserWithAccountAndApiKey({ email: 'u1@test.local' })
    );

    await assert.rejects(() =>
      dbCtx.pool.query('UPDATE credit_balances SET balance = -5 WHERE account_id = $1', [
        created.accountId,
      ])
    );

    const paymentsRepo = new PaymentsRepository(dbCtx.pool);
    const first = await paymentsRepo.claimX402Nonce({
      network: 'eip155:8453',
      payerAddress: '0x1111111111111111111111111111111111111111',
      payToAddress: '0x2222222222222222222222222222222222222222',
      assetAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amountAtomic: '150000',
      nonce: '0x' + '11'.repeat(32),
      endpoint: '/api/company',
    });
    assert.ok(first);

    const duplicate = await paymentsRepo.claimX402Nonce({
      network: 'eip155:8453',
      payerAddress: '0x1111111111111111111111111111111111111111',
      payToAddress: '0x2222222222222222222222222222222222222222',
      assetAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amountAtomic: '150000',
      nonce: '0x' + '11'.repeat(32),
      endpoint: '/api/company',
    });
    assert.equal(duplicate, null);
  });

  it('garantit l’atomicité et empêche la double dépense concurrente du dernier crédit', async () => {
    const usersRepo = new UsersRepository(dbCtx.pool, TEST_PEPPER);
    const creditsRepo = new CreditsRepository(dbCtx.pool);
    const created = await usersRepo.createUserWithAccountAndApiKey({ email: 'race@test.local' });

    await creditsRepo.applyEntry({
      accountId: created.accountId,
      delta: 1,
      entryType: 'grant',
      referenceType: 'test',
      referenceId: 'single-credit',
      idempotencyKey: 'grant:single-credit',
    });

    const [d1, d2] = await Promise.all([
      creditsRepo.debitCredits({ accountId: created.accountId, amount: 1, requestId: 'req-a' }),
      creditsRepo.debitCredits({ accountId: created.accountId, amount: 1, requestId: 'req-b' }),
    ]);

    const successes = [d1, d2].filter((d) => d.applied);
    const failures = [d1, d2].filter((d) => d.insufficient);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);

    const balance = await creditsRepo.getBalance(created.accountId);
    const ledgerSum = await creditsRepo.computeLedgerBalance(created.accountId);
    assert.equal(balance.balance, 0);
    assert.equal(ledgerSum, 0);
  });
});
