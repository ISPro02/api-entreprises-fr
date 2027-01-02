'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { createMcpServerInstance } = require('../../src/mcp/server');
const { NETWORKS } = require('../../src/config/constants');
const { makeJsonResponse } = require('../helpers/fixtures');

it('blocks a second signed retry across fresh MCP clients using the real offline Sepolia signer', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => home);
  const chain = NETWORKS.BASE_SEPOLIA;
  const key = generatePrivateKey();
  const payTo = '0x1111111111111111111111111111111111111111';
  const env = {
    API_BASE_URL: 'https://api.example.invalid',
    MCP_EVM_PRIVATE_KEY: key, MCP_ALLOW_AUTO_PAY: 'true',
    MCP_ALLOWED_NETWORK: chain.caip2, MCP_ALLOWED_PAY_TO: payTo,
    MCP_MAX_PAYMENT_USDC: '0.15', MCP_MAX_CUMULATIVE_USDC: '0.15',
  };
  let signed = 0;
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    if (new Headers(options.headers).has('payment-signature')) {
      signed++;
      return makeJsonResponse({ siren: '552032534' }, 200);
    }
    return makeJsonResponse({
      x402Version: 2, resource: { url: String(url), description: 'test', mimeType: 'application/json' },
      accepts: [{ scheme: 'exact', network: chain.caip2, amount: '150000',
        asset: chain.usdcAddress, payTo, maxTimeoutSeconds: 120, extra: { ...chain.eip712Domain } }],
    }, 402);
  };
  const lookup = () => createMcpServerInstance({ env, fetchImpl })
    .verifyFrenchCompany({ query: '552032534' });
  await lookup();
  assert.equal(signed, 1);
  const second = await lookup();
  assert.equal(second.isError, true);
  assert.equal(signed, 1);
  assert.equal(calls, 3);
  const payer = privateKeyToAccount(key).address.toLowerCase();
  const counter = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
  assert.equal(fs.readFileSync(counter, 'utf8').trim(), '150000');
});

it('bounds real offline authorizations by the version-specific amount and refuses alternate transfer methods', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-amount-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => home);
  const chain = NETWORKS.BASE_SEPOLIA;
  const payTo = '0x1111111111111111111111111111111111111111';
  const base = { scheme: 'exact', asset: chain.usdcAddress, payTo,
    maxTimeoutSeconds: 60, extra: { ...chain.eip712Domain } };
  const run = async (version, requirement, shouldSign) => {
    const key = generatePrivateKey();
    const payer = privateKeyToAccount(key).address.toLowerCase();
    let payload;
    const mcp = createMcpServerInstance({
      env: { API_BASE_URL: 'https://api.example.invalid', MCP_EVM_PRIVATE_KEY: key,
        MCP_ALLOW_AUTO_PAY: 'true', MCP_ALLOWED_NETWORK: chain.caip2, MCP_ALLOWED_PAY_TO: payTo,
        MCP_MAX_PAYMENT_USDC: '0.15', MCP_MAX_CUMULATIVE_USDC: '0.15' },
      fetchImpl: async (url, opts) => {
        const headers = new Headers(opts.headers);
        const signed = headers.get('payment-signature') || headers.get('x-payment');
        if (signed) {
          payload = JSON.parse(Buffer.from(signed, 'base64').toString('utf8'));
          return makeJsonResponse({ siren: '552032534' }, 200);
        }
        return makeJsonResponse({ x402Version: version,
          resource: { url: String(url) }, extensions: { eip2612GasSponsoring: {}, erc20ApprovalGasSponsoring: {} },
          accepts: [requirement] }, 402);
      },
    });
    try {
      const result = await mcp.verifyFrenchCompany({ query: '552032534' });
      const counter = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
      if (shouldSign) {
        assert.equal(result.isError, undefined);
        assert.equal(payload.payload.authorization.value, '150000');
        assert.equal(payload.payload.authorization.to.toLowerCase(), payTo.toLowerCase());
        assert.equal(payload.extensions, undefined);
        assert.equal(fs.readFileSync(counter, 'utf8'), '150000\n');
      } else {
        assert.equal(result.isError, true);
        assert.equal(payload, undefined);
        assert.equal(mcp.policy.spentAtomic, 0n);
        assert.equal(fs.existsSync(counter), false);
      }
    } finally { await mcp.server.close(); }
  };
  await run(1, { ...base, network: chain.id, amount: '150000', maxAmountRequired: '900000' }, false);
  await run(2, { ...base, network: chain.caip2, amount: '150000', maxAmountRequired: '900000' }, false);
  await run(1, { ...base, network: chain.id, amount: '150000' }, false);
  await run(2, { ...base, network: chain.caip2, maxAmountRequired: '150000' }, false);
  await run(2, { ...base, network: chain.caip2, amount: '150000', extra: { ...chain.eip712Domain, assetTransferMethod: 'permit2' } }, false);
  await run(2, { ...base, network: chain.caip2, amount: '150000', maxTimeoutSeconds: undefined }, false);
  await run(1, { ...base, network: chain.id, maxAmountRequired: '150000' }, true);
  await run(2, { ...base, network: chain.caip2, amount: '150000' }, true);
});
