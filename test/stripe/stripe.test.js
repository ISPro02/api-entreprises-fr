'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const Stripe = require('stripe');
const { loadConfig } = require('../../src/config/env');
const { createApp } = require('../../src/app');
const { UsersRepository } = require('../../src/database/repositories/usersRepo');
const { CreditsRepository } = require('../../src/database/repositories/creditsRepo');
const { createTestDatabase } = require('../helpers/testDb');

const TEST_PEPPER = 'test-pepper-secret-minimum-32-characters-long';
const TEST_WEBHOOK_SECRET = 'whsec_test_simulated_only_never_real_12345';
const TEST_PACKS = JSON.stringify([
  {
    id: 'starter',
    label: 'Pack Starter',
    credits: 50,
    stripePriceId: 'price_test_starter',
    currency: 'eur',
    amountMinor: 900,
  },
]);

function signStripeTestPayload(payloadObj) {
  const payload = JSON.stringify({ livemode: false, ...payloadObj });
  const header = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: TEST_WEBHOOK_SECRET,
  });
  return { payload, header };
}

describe('Stripe Checkout & Webhooks (signatures HMAC simulées)', () => {
  let dbCtx;
  let appCtx;
  let apiKey;
  let accountId;
  let creditsRepo;
  let mockStripe;

  beforeEach(async () => {
    dbCtx = await createTestDatabase();
    const usersRepo = new UsersRepository(dbCtx.pool, TEST_PEPPER);
    creditsRepo = new CreditsRepository(dbCtx.pool);
    const created = await usersRepo.createUserWithAccountAndApiKey({
      email: 'billing@test.local',
      keyMode: 'test',
    });
    apiKey = created.apiKey;
    accountId = created.accountId;

    const realStripeForCrypto = new Stripe('sk_test_simulated_only_not_real');
    mockStripe = {
      webhooks: realStripeForCrypto.webhooks,
      checkout: {
        sessions: {
          create: async (params) => ({
            id: 'cs_test_session_123',
            url: 'https://checkout.stripe.com/c/pay/cs_test_session_123',
            amount_total: 900 * params.line_items[0].quantity,
            currency: 'eur',
            customer: 'cus_test_123',
            metadata: params.metadata,
          }),
        },
      },
    };

    appCtx = createApp({
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        NETWORK: 'base-sepolia',
        PUBLIC_BASE_URL: 'https://api.test.local',
        API_KEY_PEPPER: TEST_PEPPER,
        STRIPE_SECRET_KEY: 'sk_test_simulated_only_not_real',
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_CREDIT_PACKS_JSON: TEST_PACKS,
      },
      pool: dbCtx.pool,
      usersRepo,
      creditsRepo,
      stripeClient: mockStripe,
      syncFacilitatorOnStart: false,
    });
  });

  async function openOrder() {
    await request(appCtx.app).post('/api/stripe/checkout')
      .set('X-API-Key', apiKey).send({ packId: 'starter' }).expect(201);
  }

  it('matches each signed payment against its persisted Checkout order before crediting', async () => {
    await openOrder();
    const meta = { account_id: accountId, credits: '50', pack_id: 'starter' };
    const changes = [
      { amount_total: 899 }, { currency: 'usd' }, { id: 'cs_test_unknown' },
      { client_reference_id: 'other' }, { metadata: { ...meta, credits: '51' } },
      { metadata: { ...meta, quantity: '2' } }, { metadata: { ...meta, pack_id: 'other' } },
    ];
    for (const [i, change] of changes.entries()) {
      const signed = signStripeTestPayload({ id: 'evt_mismatch_' + i,
        type: 'checkout.session.completed', data: { object: {
          id: 'cs_test_session_123', payment_status: 'paid', payment_intent: 'pi_order',
          amount_total: 900, currency: 'eur', metadata: meta, ...change,
        } } });
      await request(appCtx.app).post('/api/stripe/webhook')
        .set('Content-Type', 'application/json').set('Stripe-Signature', signed.header)
        .send(signed.payload).expect(500);
    }
    assert.equal((await creditsRepo.listLedger(accountId)).length, 0);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 0);
  });

  it('rejects signed live or ambiguous events before a test account can be credited', async () => {
    await openOrder();
    const deliver = (livemode, status) => {
      const signed = signStripeTestPayload({
        id: 'evt_isolation', type: 'checkout.session.completed', livemode,
        data: { object: {
          id: 'cs_test_session_123', payment_status: 'paid', payment_intent: 'pi_isolation',
          amount_total: 900, currency: 'eur',
          metadata: { account_id: accountId, credits: '50', pack_id: 'starter' },
        } },
      });
      return request(appCtx.app).post('/api/stripe/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', signed.header).send(signed.payload).expect(status);
    };
    for (const mode of [true, undefined, null, 'false']) {
      await deliver(mode, 400);
      assert.equal((await creditsRepo.listLedger(accountId)).length, 0);
    }
    await deliver(false, 200);
    await deliver(false, 200);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 50);
    assert.equal((await creditsRepo.listLedger(accountId)).length, 1);
  });

  afterEach(async () => {
    await dbCtx.close();
  });

  it('crée une session Checkout authentifiée et bloque pack inconnu ou open redirect', async () => {
    const noAuth = await request(appCtx.app)
      .post('/api/stripe/checkout')
      .send({ packId: 'starter' });
    assert.equal(noAuth.status, 401);

    const badPack = await request(appCtx.app)
      .post('/api/stripe/checkout')
      .set('X-API-Key', apiKey)
      .send({ packId: 'unknown' });
    assert.equal(badPack.status, 400);

    const openRedirect = await request(appCtx.app)
      .post('/api/stripe/checkout')
      .set('X-API-Key', apiKey)
      .send({ packId: 'starter', successUrl: 'https://evil.example/steal' });
    assert.equal(openRedirect.status, 400);

    const ok = await request(appCtx.app)
      .post('/api/stripe/checkout')
      .set('X-API-Key', apiKey)
      .send({ packId: 'starter', quantity: 2 });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.sessionId, 'cs_test_session_123');
    assert.equal(ok.body.credits, 100);
  });

  it('rejette tout webhook sans signature ou avec signature invalide', async () => {
    const noSig = await request(appCtx.app)
      .post('/api/stripe/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ id: 'evt_bad', type: 'checkout.session.completed' }));
    assert.equal(noSig.status, 400);

    const badSig = await request(appCtx.app)
      .post('/api/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', 't=123,v1=deadbeef')
      .send(JSON.stringify({ id: 'evt_bad', type: 'checkout.session.completed' }));
    assert.equal(badSig.status, 400);
  });

  it('crédite uniquement si payment_status === paid et reste strictement idempotent', async () => {
    await openOrder();
    const unpaidEvent = {
      id: 'evt_unpaid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_unpaid',
          payment_status: 'unpaid',
          metadata: { account_id: accountId, credits: '50', pack_id: 'starter' },
        },
      },
    };
    const unpaid = signStripeTestPayload(unpaidEvent);
    const rUnpaid = await request(appCtx.app)
      .post('/api/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', unpaid.header)
      .send(unpaid.payload);
    assert.equal(rUnpaid.status, 200);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 0);

    const paidEvent = {
      id: 'evt_paid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_session_123',
          payment_status: 'paid',
          payment_intent: 'pi_test_1',
          amount_total: 900,
          currency: 'eur',
          metadata: { account_id: accountId, credits: '50', pack_id: 'starter' },
        },
      },
    };
    const paid = signStripeTestPayload(paidEvent);

    // Envoi concurrent du même webhook -> crédité exactement UNE fois
    const [resA, resB] = await Promise.all([
      request(appCtx.app)
        .post('/api/stripe/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', paid.header)
        .send(paid.payload),
      request(appCtx.app)
        .post('/api/stripe/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', paid.header)
        .send(paid.payload),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 50);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 50);
  });

  it('gère les échecs de paiement, les remboursements et les litiges', async () => {
    await openOrder();
    // 1. Achat réussi de 50 crédits
    const paid = signStripeTestPayload({
      id: 'evt_paid_for_refund',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_session_123',
          payment_status: 'paid',
          payment_intent: 'pi_ref_1',
          amount_total: 900,
          currency: 'eur',
          metadata: { account_id: accountId, credits: '50', pack_id: 'starter' },
        },
      },
    });
    await request(appCtx.app)
      .post('/api/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', paid.header)
      .send(paid.payload);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 50);

    // 2. Remboursement partiel de 50% (450/900) -> reprend 25 crédits
    const refund = signStripeTestPayload({
      id: 'evt_refund_1',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_1',
          payment_intent: 'pi_ref_1',
          amount: 900,
          amount_refunded: 450,
          currency: 'eur',
        },
      },
    });
    const rRef = await request(appCtx.app)
      .post('/api/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', refund.header)
      .send(refund.payload);
    assert.equal(rRef.status, 200);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 25);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 25);

    // Remboursement cumulatif, puis événement ancien reçu hors ordre.
    for (const [id, amount] of [['evt_full', 900], ['evt_old', 450], ['evt_full_again', 900]]) {
      const signed = signStripeTestPayload({ id, type: 'charge.refunded', data: { object: {
        id: 'ch_test_1', payment_intent: 'pi_ref_1', amount: 900, amount_refunded: amount, currency: 'eur',
      } } });
      const result = await request(appCtx.app).post('/api/stripe/webhook')
        .set('Content-Type', 'application/json').set('Stripe-Signature', signed.header).send(signed.payload);
      assert.equal(result.status, 200);
      assert.equal((await creditsRepo.getBalance(accountId)).balance, 0);
      assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
    }

    // 3. Paiement échoué
    const fail = signStripeTestPayload({
      id: 'evt_fail_1',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_fail_1',
          amount: 900,
          currency: 'eur',
          metadata: { account_id: accountId },
          last_payment_error: { code: 'card_declined' },
        },
      },
    });
    const rFail = await request(appCtx.app)
      .post('/api/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', fail.header)
      .send(fail.payload);
    assert.equal(rFail.status, 200);

    // 4. Historique des transactions accessible via API authentifiée
    const history = await request(appCtx.app)
      .get('/api/account/transactions')
      .set('X-API-Key', apiKey);
    assert.equal(history.status, 200);
    assert.equal(history.body.credit_ledger.length, 3);
  });

  it('preserves ledger integrity when spent credits are disputed and later refunded', async () => {
    await openOrder();
    const deliver = async (id, type, object) => {
      const signed = signStripeTestPayload({ id, type, data: { object } });
      const response = await request(appCtx.app).post('/api/stripe/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', signed.header).send(signed.payload);
      assert.equal(response.status, 200);
    };
    await deliver('evt_spent_purchase', 'checkout.session.completed', {
      id: 'cs_test_session_123', payment_status: 'paid', payment_intent: 'pi_spent',
      amount_total: 900, currency: 'eur',
      metadata: { account_id: accountId, credits: '50', pack_id: 'starter' },
    });
    const debit = await creditsRepo.debitCredits({ accountId, amount: 40, requestId: 'spent-before-dispute' });
    assert.equal(debit.applied, true);
    const dispute = { id: 'dp_spent', payment_intent: 'pi_spent', reason: 'fraudulent' };
    await deliver('evt_spent_dispute', 'charge.dispute.created', dispute);
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 0);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
    await deliver('evt_spent_dispute_retry', 'charge.dispute.created', dispute);
    await creditsRepo.applyEntry({
      accountId, delta: 20, entryType: 'grant', referenceType: 'test',
      referenceId: 'later-grant', idempotencyKey: 'grant:later-grant',
    });
    await deliver('evt_spent_refund', 'charge.refunded', {
      id: 'ch_spent', payment_intent: 'pi_spent', amount: 900, amount_refunded: 900, currency: 'eur',
    });
    assert.equal((await creditsRepo.getBalance(accountId)).balance, 20);
    assert.equal(await creditsRepo.computeLedgerBalance(accountId), 20);
  });

  for (const [status, spent, before, during, expected] of [
    ['won', 40, 0, 0, 10],
    ['lost', 40, 0, 0, 0],
    ['won', 40, 0, 90, 5],
    ['won', 0, 180, 450, 25],
    ['warning_closed', 0, 0, 0, 50],
    ['won', 0, 0, 900, 0],
    ['won', 50, 0, 0, 0],
  ]) {
    it('reconciles ' + status + ' dispute with spent/refunds ' + [spent, before, during], async () => {
    await openOrder();
      const deliver = async (id, type, object) => {
        const signed = signStripeTestPayload({ id, type, data: { object } });
        await request(appCtx.app).post('/api/stripe/webhook')
          .set('Content-Type', 'application/json')
          .set('Stripe-Signature', signed.header).send(signed.payload).expect(200);
      };
      const payment = { payment_intent: 'pi_close', currency: 'eur' };
      await deliver('evt_buy', 'checkout.session.completed', {
        ...payment, id: 'cs_test_session_123', payment_status: 'paid', amount_total: 900,
        metadata: { account_id: accountId, credits: '50', pack_id: 'starter' },
      });
      if (spent) await creditsRepo.debitCredits({ accountId, amount: spent, requestId: 'used' });
      const refund = amount => deliver('evt_refund_' + amount, 'charge.refunded', {
        ...payment, id: 'ch_close', amount: 900, amount_refunded: amount,
      });
      if (before) await refund(before);
      const dispute = { ...payment, id: 'dp_close', reason: 'fraudulent' };
      await deliver('evt_open', 'charge.dispute.created', dispute);
      if (during) await refund(during);
      const close = id => deliver(id, 'charge.dispute.closed', { ...dispute, status });
      await Promise.all([close('evt_finish_a'), close('evt_finish_b')]);
      await close('evt_finish_a');
      assert.equal((await creditsRepo.getBalance(accountId)).balance, expected);
      assert.equal(await creditsRepo.computeLedgerBalance(accountId), expected);
      const ledger = await creditsRepo.listLedger(accountId);
      assert.equal(ledger.filter(row => row.reference_type === 'stripe_dispute_release').length,
        expected > 0 ? 1 : 0);
      if (during !== 900) {
        await refund(900);
        assert.equal(await creditsRepo.computeLedgerBalance(accountId), 0);
      }
    });
  }
});

describe('Payment mode isolation', () => {
  const staging = {
    NODE_ENV: 'production', NETWORK: 'base-sepolia', ALLOW_TESTNET_IN_PRODUCTION: 'true',
    PUBLIC_BASE_URL: 'https://staging.example.invalid', API_KEY_PEPPER: TEST_PEPPER,
    X402_PAY_TO: '0x1111111111111111111111111111111111111111',
    STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  };

  it('only accepts test credentials in Sepolia staging', () => {
    for (const prefix of ['sk', 'rk']) {
      const key = prefix + '_live_placeholder';
      for (const NODE_ENV of ['production', 'development', 'test']) {
        assert.throws(() => loadConfig({ ...staging, NODE_ENV, STRIPE_SECRET_KEY: key }),
          /Stripe live interdite/);
      }
      const cfg = loadConfig({ ...staging, STRIPE_SECRET_KEY: prefix + '_test_placeholder' });
      assert.equal(cfg.networkConfig.isTestnet, true);
    }
    assert.throws(() => loadConfig({ ...staging, STRIPE_SECRET_KEY: 'unknown' }),
      /Format STRIPE_SECRET_KEY/);
  });
});
