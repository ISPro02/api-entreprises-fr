'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../../src/app');
const { createFacilitatorClient } = require('../../src/payments/x402/cdpFacilitator');
const { X402PaymentPolicy } = require('../../src/payments/x402/policy');
const { SettlementGuard } = require('../../src/payments/x402/settlementGuard');
const { PaymentsRepository } = require('../../src/database/repositories/paymentsRepo');
const { PaymentPolicyError } = require('../../src/utils/errors');
const { NETWORKS } = require('../../src/config/constants');
const { createTestDatabase } = require('../helpers/testDb');
const { DANONE_RECORD, makeJsonResponse } = require('../helpers/fixtures');

const PAY_TO = '0x1111111111111111111111111111111111111111';
const ATTACKER = '0x9999999999999999999999999999999999999999';
const FAKE_TOKEN = '0x2222222222222222222222222222222222222222';
const PAYER = '0x3333333333333333333333333333333333333333';
const NONCE_1 = '0x' + 'aa'.repeat(32);

function makeValidChallenge(overrides = {}) {
  return {
    x402Version: 2,
    resource: { url: 'https://api.example.com/api/company' },
    accepts: [
      {
        scheme: 'exact',
        network: NETWORKS.BASE_MAINNET.caip2,
        amount: '150000',
        asset: NETWORKS.BASE_MAINNET.usdcAddress,
        payTo: PAY_TO,
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
      },
    ],
    ...overrides,
  };
}

describe('x402 Coinbase CDP & PaymentPolicy', () => {
  it('refuse le facilitateur x402.org sur Base Mainnet', () => {
    assert.throws(
      () =>
        createFacilitatorClient({
          isProduction: true,
          networkConfig: NETWORKS.BASE_MAINNET,
          CDP_FACILITATOR_URL: 'https://x402.org/facilitator',
          CDP_API_KEY_ID: 'id',
          CDP_API_KEY_SECRET: 'secret',
        }),
      /interdit sur Base Mainnet/
    );
  });

  it('refuse Base Mainnet en production sans clés CDP', () => {
    assert.throws(
      () =>
        createFacilitatorClient({
          isProduction: true,
          networkConfig: NETWORKS.BASE_MAINNET,
          CDP_FACILITATOR_URL: 'https://api.cdp.coinbase.com/platform/v2/x402',
        }),
      /CDP_API_KEY_ID et CDP_API_KEY_SECRET/
    );
  });

  it('valide un challenge Base Mainnet conforme et refuse toute altération malveillante', () => {
    const policy = new X402PaymentPolicy({
      allowedNetwork: 'eip155:8453',
      allowedPayTo: [PAY_TO],
      maxPerRequestAtomic: '150000',
      maxCumulativeAtomic: '300000',
      maxTimeoutSeconds: 120,
      allowedHosts: ['api.example.com'],
    });

    const targetUrl = 'https://api.example.com/api/company?q=552032534';
    const valid = policy.validateAndSelect(makeValidChallenge(), targetUrl);
    assert.equal(valid.amountAtomic, 150000n);

    // Mauvais réseau (Base Sepolia au lieu de Base Mainnet)
    assert.throws(
      () =>
        policy.validateAndSelect(
          makeValidChallenge({
            accepts: [{ ...makeValidChallenge().accepts[0], network: 'eip155:84532' }],
          }),
          targetUrl
        ),
      PaymentPolicyError
    );

    // Faux contrat token
    assert.throws(
      () =>
        policy.validateAndSelect(
          makeValidChallenge({
            accepts: [{ ...makeValidChallenge().accepts[0], asset: FAKE_TOKEN }],
          }),
          targetUrl
        ),
      PaymentPolicyError
    );

    // Mauvais destinataire
    assert.throws(
      () =>
        policy.validateAndSelect(
          makeValidChallenge({
            accepts: [{ ...makeValidChallenge().accepts[0], payTo: ATTACKER }],
          }),
          targetUrl
        ),
      PaymentPolicyError
    );

    // Montant exorbitant
    assert.throws(
      () =>
        policy.validateAndSelect(
          makeValidChallenge({
            accepts: [{ ...makeValidChallenge().accepts[0], amount: '999999999' }],
          }),
          targetUrl
        ),
      PaymentPolicyError
    );

    // Timeout abusif
    assert.throws(
      () =>
        policy.validateAndSelect(
          makeValidChallenge({
            accepts: [{ ...makeValidChallenge().accepts[0], maxTimeoutSeconds: 3600 }],
          }),
          targetUrl
        ),
      PaymentPolicyError
    );

    // Mauvaise origine de ressource
    assert.throws(
      () =>
        policy.validateAndSelect(
          makeValidChallenge({ resource: { url: 'https://evil.example.net/api/company' } }),
          targetUrl
        ),
      PaymentPolicyError
    );

    // Plafond cumulé dépassé
    const r1 = policy.reserve(150000n);
    r1.commit();
    const r2 = policy.reserve(150000n);
    r2.commit();
    assert.throws(() => policy.validateAndSelect(makeValidChallenge(), targetUrl), PaymentPolicyError);
  });
});

describe('x402 SettlementGuard anti-replay & middleware Express v2', () => {
  let dbCtx;

  beforeEach(async () => {
    dbCtx = await createTestDatabase();
  });

  afterEach(async () => {
    await dbCtx.close();
  });

  it('writes one payment for each settled nonce and ignores repeated finalization', async () => {
    const repo = new PaymentsRepository(dbCtx.pool);
    const guard = new SettlementGuard({ paymentsRepo: repo });
    const payment = { network: 'eip155:84532', payerAddress: PAYER, payToAddress: PAY_TO,
      assetAddress: NETWORKS.BASE_SEPOLIA.usdcAddress, amountAtomic: '150000', nonce: NONCE_1,
      endpoint: '/api/company', txHash: '0x' + 'bb'.repeat(32) };
    assert.equal((await guard.claim(payment)).allowed, true);
    assert.equal(await guard.recordSettled(payment), true);
    assert.equal(await guard.recordSettled({ ...payment, txHash: '0x' + 'cc'.repeat(32) }), false);
    const rows = await dbCtx.pool.query("SELECT external_id FROM payment_transactions WHERE provider='x402'");
    assert.deepEqual(rows.rows.map(row => row.external_id), [payment.txHash]);
  });

  it('rolls back both settlement writes on PostgreSQL failure and allows durable reconciliation', {
    skip: !process.env.TEST_DATABASE_URL,
  }, async () => {
    const repo = new PaymentsRepository(dbCtx.pool);
    const guard = new SettlementGuard({ paymentsRepo: repo });
    const payment = { network: 'eip155:84532', payerAddress: PAYER, payToAddress: PAY_TO,
      assetAddress: NETWORKS.BASE_SEPOLIA.usdcAddress, amountAtomic: '150000', nonce: NONCE_1,
      endpoint: '/api/company', txHash: '0x' + 'cc'.repeat(32) };
    await guard.claim(payment);
    const save = repo.upsertPaymentTransaction.bind(repo);
    repo.upsertPaymentTransaction = async (...args) => {
      await save(...args);
      throw new Error('simulated interrupted commit');
    };
    await assert.rejects(() => guard.recordSettled(payment), /interrupted commit/);
    const state = await dbCtx.pool.query('SELECT status, tx_hash FROM x402_transactions');
    assert.deepEqual(state.rows, [{ status: 'pending', tx_hash: null }]);
    assert.equal((await dbCtx.pool.query('SELECT id FROM payment_transactions')).rowCount, 0);
    assert.equal((await guard.claim(payment)).allowed, false);
    repo.upsertPaymentTransaction = save;
    assert.equal(await guard.recordSettled(payment), true);
    assert.equal((await dbCtx.pool.query('SELECT id FROM payment_transactions')).rowCount, 1);
  });

  it('bloque les doubles traitements concurrents et les replays de nonce en base', async () => {
    const paymentsRepo = new PaymentsRepository(dbCtx.pool);
    const guard = new SettlementGuard({ paymentsRepo });

    const params = {
      network: 'eip155:8453',
      payerAddress: PAYER,
      payToAddress: PAY_TO,
      assetAddress: NETWORKS.BASE_MAINNET.usdcAddress,
      amountAtomic: '150000',
      nonce: NONCE_1,
      endpoint: '/api/company',
      requestId: 'req-1',
    };

    const first = await guard.claim(params);
    assert.equal(first.allowed, true);

    // Tentative concurrente in-flight
    const dupInFlight = await guard.claim(params);
    assert.equal(dupInFlight.allowed, false);
    assert.equal(dupInFlight.reason, 'duplicate_in_flight');

    // Finalise puis rejoue (détecté en base PostgreSQL via contrainte UNIQUE)
    await guard.recordSettled({ ...params, txHash: '0x' + 'bb'.repeat(32) });
    const dupDb = await guard.claim(params);
    assert.equal(dupDb.allowed, false);
    assert.equal(dupDb.reason, 'duplicate_nonce');
  });

  it('retourne un challenge HTTP 402 v2 valide sur /api/company sans paiement', async () => {
    const mockFacilitator = {
      getSupported: async () => ({
        kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }],
        extensions: [],
        signers: {},
      }),
      verify: async () => ({ isValid: false, invalidReason: 'invalid_signature' }),
      settle: async () => ({ success: false, errorReason: 'not_called' }),
    };

    const { app } = createApp({
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        NETWORK: 'base-sepolia',
        X402_PAY_TO: PAY_TO,
        PRICE_USDC: '0.15',
        PUBLIC_BASE_URL: 'https://api.example.com',
      },
      facilitatorClientOverride: mockFacilitator,
      fetchImpl: async () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 }),
      syncFacilitatorOnStart: true,
    });

    const res = await request(app).get('/api/company?q=552032534');
    assert.equal(res.status, 402);
    assert.ok(res.headers['payment-required']);

    const decoded = JSON.parse(
      Buffer.from(res.headers['payment-required'], 'base64').toString('utf8')
    );
    assert.equal(decoded.x402Version, 2);
    assert.equal(decoded.accepts[0].network, 'eip155:84532');
    assert.equal(decoded.accepts[0].payTo, PAY_TO);
    assert.equal(decoded.accepts[0].amount, '150000');
  });

  it('retourne 502 si le facilitateur est indisponible lors du paiement', async () => {
    const downFacilitator = {
      getSupported: async () => {
        throw new Error('Facilitator down');
      },
      verify: async () => {
        throw new Error('Facilitator down');
      },
      settle: async () => {
        throw new Error('Facilitator down');
      },
    };

    const { app } = createApp({
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        NETWORK: 'base-sepolia',
        X402_PAY_TO: PAY_TO,
        PRICE_USDC: '0.15',
        PUBLIC_BASE_URL: 'https://api.example.com',
      },
      facilitatorClientOverride: downFacilitator,
      fetchImpl: async () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 }),
      syncFacilitatorOnStart: true,
    });

    const res = await request(app).get('/api/company?q=552032534');
    assert.equal(res.status >= 500, true);
  });
});
