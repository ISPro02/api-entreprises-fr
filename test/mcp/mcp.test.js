'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadMcpConfig, createMcpServerInstance } = require('../../src/mcp/server');
const { verifyFrenchCompanyInputSchema } = require('../../src/validators/mcpSchemas');
const { NETWORKS } = require('../../src/config/constants');
const { makeJsonResponse } = require('../helpers/fixtures');

const PAY_TO = '0x1111111111111111111111111111111111111111';
const ATTACKER = '0x9999999999999999999999999999999999999999';
const DUMMY_KEY = '0x' + '01'.repeat(32);

describe('MCP Server Security & Policy', () => {
  it('désactive la signature automatique par défaut et ignore PRIVATE_KEY générique', () => {
    const cfg = loadMcpConfig({
      API_BASE_URL: 'https://api.example.com',
      PRIVATE_KEY: DUMMY_KEY,
    });
    assert.equal(cfg.autoPayEnabled, false);
    assert.equal(cfg.evmPrivateKey, null);
  });

  it('refuse MCP_ALLOW_AUTO_PAY=true sans liste blanche MCP_ALLOWED_PAY_TO', () => {
    assert.throws(
      () =>
        loadMcpConfig({
          API_BASE_URL: 'https://api.example.com',
          MCP_ALLOW_AUTO_PAY: 'true',
          MCP_EVM_PRIVATE_KEY: DUMMY_KEY,
        }),
      /MCP_ALLOWED_PAY_TO/
    );
  });

  it('expose des annotations honnêtes selon le mode (auto-pay vs manuel)', () => {
    const manual = createMcpServerInstance({
      env: { API_BASE_URL: 'https://api.example.com' },
    });
    assert.equal(manual.verifyAnnotations.readOnlyHint, true);
    assert.equal(manual.verifyAnnotations.idempotentHint, true);
    assert.equal(manual.searchPreviewAnnotations.readOnlyHint, true);

    const auto = createMcpServerInstance({
      env: {
        API_BASE_URL: 'https://api.example.com',
        MCP_ALLOW_AUTO_PAY: 'true',
        MCP_ALLOWED_PAY_TO: PAY_TO,
        MCP_EVM_PRIVATE_KEY: DUMMY_KEY,
      },
      signerOverride: { signPayment: async () => ({}) },
    });
    assert.equal(auto.verifyAnnotations.readOnlyHint, false);
    assert.equal(auto.verifyAnnotations.idempotentHint, false);
    assert.equal(auto.verifyAnnotations.openWorldHint, true);
  });

  it('valide les arguments Zod (rejette espaces et requêtes trop longues)', () => {
    assert.equal(verifyFrenchCompanyInputSchema.query.safeParse('   ').success, false);
    assert.equal(verifyFrenchCompanyInputSchema.query.safeParse('a').success, false);
    assert.equal(verifyFrenchCompanyInputSchema.query.safeParse('a'.repeat(121)).success, false);
    assert.equal(verifyFrenchCompanyInputSchema.query.safeParse(' 552032534 ').success, true);
  });

  it('refuse de signer un challenge malveillant (destinataire ou montant falsifié)', async () => {
    let signerCalled = false;
    const mcp = createMcpServerInstance({
      env: {
        API_BASE_URL: 'https://api.example.com',
        MCP_ALLOW_AUTO_PAY: 'true',
        MCP_ALLOWED_PAY_TO: PAY_TO,
        MCP_ALLOWED_NETWORK: 'eip155:8453',
        MCP_MAX_PAYMENT_USDC: '0.15',
        MCP_EVM_PRIVATE_KEY: DUMMY_KEY,
      },
      signerOverride: {
        signPayment: async () => {
          signerCalled = true;
          return { 'PAYMENT-SIGNATURE': 'signed' };
        },
      },
      fetchImpl: async () =>
        makeJsonResponse(
          {
            x402Version: 2,
            accepts: [
              {
                scheme: 'exact',
                network: NETWORKS.BASE_MAINNET.caip2,
                amount: '500000000', // 500 USDC !
                asset: NETWORKS.BASE_MAINNET.usdcAddress,
                payTo: ATTACKER,
                maxTimeoutSeconds: 60,
              },
            ],
          },
          402
        ),
    });

    const result = await mcp.verifyFrenchCompany({ query: '552032534' });
    assert.equal(signerCalled, false, 'Le signer NE DOIT JAMAIS être appelé');
    assert.equal(result.isError, true);

    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.status, 'PAYMENT_REJECTED_OR_BLOCKED');
    assert.equal(parsed.auto_payment_error.code, 'PAYMENT_POLICY_VIOLATION');
    // Test de non-régression sur la double lecture response.json()
    assert.equal(parsed.payment_requirements.pay_to_address, ATTACKER);
    assert.equal(parsed.payment_requirements.price, '500 USDC');
  });

  it('signe un challenge conforme et retourne le reçu de paiement PAYMENT-RESPONSE', async () => {
    let callCount = 0;
    const receipt = Buffer.from(
      JSON.stringify({ success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:8453' })
    ).toString('base64');

    const mcp = createMcpServerInstance({
      env: {
        API_BASE_URL: 'https://api.example.com',
        MCP_ALLOW_AUTO_PAY: 'true',
        MCP_ALLOWED_PAY_TO: PAY_TO,
        MCP_ALLOWED_NETWORK: 'eip155:8453',
        MCP_MAX_PAYMENT_USDC: '0.15',
        MCP_EVM_PRIVATE_KEY: DUMMY_KEY,
      },
      signerOverride: {
        signPayment: async () => ({ 'PAYMENT-SIGNATURE': 'valid_simulated_signature' }),
      },
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return makeJsonResponse(
            {
              x402Version: 2,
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
            },
            402
          );
        }
        return makeJsonResponse(
          { siren: '552032534', nom_complet: 'DANONE' },
          200,
          { 'payment-response': receipt }
        );
      },
    });

    const result = await mcp.verifyFrenchCompany({ query: '552032534' });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.siren, '552032534');
    assert.equal(parsed.payment_receipt.transaction, '0x' + 'ab'.repeat(32));
    assert.equal(callCount, 2);
  });
});

describe('MCP budget reservation regression', () => {
  it('conserve le budget après une erreur réseau post-signature', async () => {
    let calls = 0;
    const mcp = createMcpServerInstance({
      env: {
        API_BASE_URL: 'https://api.example.com',
        MCP_ALLOW_AUTO_PAY: 'true',
        MCP_ALLOWED_PAY_TO: PAY_TO,
        MCP_EVM_PRIVATE_KEY: DUMMY_KEY,
        MCP_MAX_PAYMENT_USDC: '0.15',
        MCP_MAX_CUMULATIVE_USDC: '0.15',
      },
      signerOverride: { signPayment: async () => ({ 'PAYMENT-SIGNATURE': 'simulated' }) },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 2) throw new Error('Connection lost after transmission');
        return makeJsonResponse({
          x402Version: 2,
          accepts: [{
            scheme: 'exact',
            network: NETWORKS.BASE_MAINNET.caip2,
            amount: '150000',
            asset: NETWORKS.BASE_MAINNET.usdcAddress,
            payTo: PAY_TO,
            maxTimeoutSeconds: 60,
          }],
        }, 402);
      },
    });
    await mcp.verifyFrenchCompany({ query: '552032534' });
    assert.equal(mcp.policy.spentAtomic, 150000n);
    await mcp.verifyFrenchCompany({ query: '552032534' });
    assert.equal(calls, 3);
    assert.equal(mcp.policy.spentAtomic, 150000n);
  });

  it('refuse les réservations négatives, nulles et hors plafond', () => {
    const mcp = createMcpServerInstance({
      env: { API_BASE_URL: 'https://api.example.com', MCP_ALLOWED_PAY_TO: PAY_TO },
    });
    for (const amount of [-1n, 0n, 150001n, 1]) {
      assert.throws(() => mcp.policy.reserve(amount));
    }
    assert.equal(mcp.policy.spentAtomic, 0n);
  });
});

describe('MCP exact resource origin regression', () => {
  it('refuse un changement de protocole, de port ou des identifiants URL', () => {
    const mcp = createMcpServerInstance({
      env: { API_BASE_URL: 'https://api.example.com', MCP_ALLOWED_PAY_TO: PAY_TO },
    });
    const target = 'https://api.example.com/api/company';
    const challenge = {
      x402Version: 2,
      resource: { url: target },
      accepts: [{
        scheme: 'exact',
        network: NETWORKS.BASE_MAINNET.caip2,
        amount: '150000',
        asset: NETWORKS.BASE_MAINNET.usdcAddress,
        payTo: PAY_TO,
        maxTimeoutSeconds: 60,
      }],
    };
    assert.equal(mcp.policy.validateAndSelect(challenge, target).amountAtomic, 150000n);
    for (const url of [
      'http://api.example.com/api/company',
      'https://api.example.com:8443/api/company',
      'https://user:pass@api.example.com/api/company',
    ]) {
      assert.throws(() => mcp.policy.validateAndSelect({ ...challenge, resource: { url } }, target));
    }
  });
});

describe('MCP concurrent budget reservations', () => {
  it('allows only one concurrent signature when one payment remains', async () => {
    let signatures = 0;
    let releaseSigner;
    const gate = new Promise(resolve => { releaseSigner = resolve; });
    const mcp = createMcpServerInstance({
      env: {
        API_BASE_URL: 'https://api.example.com',
        MCP_ALLOW_AUTO_PAY: 'true',
        MCP_ALLOWED_PAY_TO: PAY_TO,
        MCP_EVM_PRIVATE_KEY: DUMMY_KEY,
        MCP_MAX_PAYMENT_USDC: '0.15',
        MCP_MAX_CUMULATIVE_USDC: '0.15',
      },
      signerOverride: {
        signPayment: async () => {
          signatures += 1;
          await gate;
          return { 'PAYMENT-SIGNATURE': 'simulated' };
        },
      },
      fetchImpl: async (_url, options) => {
        if (options.headers['PAYMENT-SIGNATURE']) return makeJsonResponse({ ok: true }, 200);
        return makeJsonResponse({
          x402Version: 2,
          accepts: [{
            scheme: 'exact',
            network: NETWORKS.BASE_MAINNET.caip2,
            amount: '150000',
            asset: NETWORKS.BASE_MAINNET.usdcAddress,
            payTo: PAY_TO,
            maxTimeoutSeconds: 60,
          }],
        }, 402);
      },
    });
    const requests = Array.from({ length: 8 }, () =>
      mcp.verifyFrenchCompany({ query: '552032534' })
    );
    releaseSigner();
    const results = await Promise.all(requests);
    assert.equal(signatures, 1);
    assert.equal(results.filter(result => result.isError === true).length, 7);
    assert.equal(mcp.policy.spentAtomic, 150000n);
    assert.equal(mcp.policy.paymentsCount, 1);
  });
});

describe('Persistent stdio spending cap', () => {
  it('survives a process restart and fails closed on contention or corruption', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { chargeLocalBudget } = require('../../src/mcp/localBudget');
    const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'payer-'));
    const params = { payer: PAY_TO, chainId: 84532, amount: 150000n, limit: 150000n };
    try {
      const first = spawnSync(process.execPath, ['-e',
        "require('./src/mcp/localBudget').chargeLocalBudget({ payer: process.argv[1], " +
        "chainId: 84532, amount: 150000n, limit: 150000n }, process.argv[2])", PAY_TO, home],
      { cwd: path.resolve(__dirname, '../..') });
      assert.equal(first.status, 0);
      assert.throws(() => chargeLocalBudget(params, home), /exceeded/);
      chargeLocalBudget({ ...params, payer: ATTACKER }, home);
      const file = path.join(home, '.mcp-entreprises-fr', '84532-' + PAY_TO + '.spent');
      fs.mkdirSync(file + '.lock');
      assert.throws(() => chargeLocalBudget(params, home), /locked/);
      fs.rmdirSync(file + '.lock');
      fs.writeFileSync(file, 'invalid');
      assert.throws(() => chargeLocalBudget(params, home), /Unreadable/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not advertise a credit debit as a read-only operation', () => {
    const mcp = createMcpServerInstance({
      env: { API_BASE_URL: 'https://api.example.com', API_KEY: 'test-only' },
    });
    assert.equal(mcp.verifyAnnotations.readOnlyHint, false);
    assert.equal(mcp.verifyAnnotations.idempotentHint, false);
  });
});

describe('Explicit MCP destinations', () => {
  it('refuses missing destinations and strips configuration values from errors', () => {
    for (const API_BASE_URL of [undefined, '', 'http://token-marker.invalid',
      'https://user:token-marker@api.example.invalid', 'https://api.example.invalid?token-marker',
      'https://api.example.invalid#token-marker']) {
      assert.throws(() => loadMcpConfig({ API_BASE_URL, API_KEY: 'test-only' }),
        error => error.message.includes('API_BASE_URL') && !error.message.includes('token-marker'));
    }
  });

  it('preserves explicit HTTPS prefixes and allows loopback HTTP only with local opt-in', () => {
    const local = { API_BASE_URL: 'http://127.0.0.1:3000' };
    assert.throws(() => loadMcpConfig(local), /API_BASE_URL/);
    assert.equal(loadMcpConfig({ ...local, MCP_ALLOW_HTTP_LOCALHOST: 'true' }).apiBaseUrl,
      local.API_BASE_URL);
    assert.equal(loadMcpConfig({ API_BASE_URL: 'https://api.example.invalid/v2/' }).apiBaseUrl,
      'https://api.example.invalid/v2');
  });
});

describe('MCP timeout configuration regression', () => {
  for (const name of ['MCP_MAX_TIMEOUT_SECONDS', 'MCP_TIMEOUT_MS']) {
    it(`rejects invalid values for ${name}`, () => {
      for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', 'abc', '2147483648', ' ']) {
        assert.throws(
          () => loadMcpConfig({ API_BASE_URL: 'https://api.example.com', [name]: value }),
          new RegExp(name)
        );
      }
    });
  }

  it('enforces the absolute x402 authorization timeout ceiling', () => {
    const env = { API_BASE_URL: 'https://api.example.com' };
    assert.equal(loadMcpConfig({ ...env, MCP_MAX_TIMEOUT_SECONDS: '300' }).maxTimeoutSeconds, 300);
    assert.throws(() => loadMcpConfig({ ...env, MCP_MAX_TIMEOUT_SECONDS: '301' }), /MCP_MAX_TIMEOUT_SECONDS/);
  });

  it('preserves explicit positive integer timeouts', () => {
    const cfg = loadMcpConfig({
      API_BASE_URL: 'https://api.example.com',
      MCP_MAX_TIMEOUT_SECONDS: '60',
      MCP_TIMEOUT_MS: '1000',
    });
    assert.equal(cfg.maxTimeoutSeconds, 60);
    assert.equal(cfg.timeoutMs, 1000);
  });
});
