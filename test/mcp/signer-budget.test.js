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
