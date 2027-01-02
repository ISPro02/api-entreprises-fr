'use strict';

// Explicit CI entrypoint only. Never include a persistent key or target mainnet.
const assert = require('node:assert/strict');
const { generateJwt } = require('@coinbase/cdp-sdk/auth');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { createPublicClient, http, isAddress, parseEventLogs, erc20Abi } = require('viem');
const { baseSepolia } = require('viem/chains');
const { x402Client } = require('@x402/core/client');
const { registerExactEvmScheme } = require('@x402/evm/exact/client');
const { createFacilitatorClient } = require('../../src/payments/x402/cdpFacilitator');
const { NETWORKS } = require('../../src/config/constants');
const { loadConfig } = require('../../src/config/env');

let stage = 'sandbox guard';
async function run() {
  const config = loadConfig();
  const chain = NETWORKS.BASE_SEPOLIA;
  const network = 'eip155:84532';
  assert.equal(process.env.GITHUB_REF, 'refs/heads/refonte/stripe-x402-validation');
  assert.equal(process.env.GITHUB_REPOSITORY, 'ISPro02/api-entreprises-fr');
  assert.equal(process.env.GITHUB_EVENT_NAME, 'push');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(config.networkConfig.caip2, network);
  assert.equal(chain.usdcAddress.toLowerCase(), '0x036cbd53842c5426634e7929541ec2318f3dcf7e');
  const payTo = config.X402_PAY_TO;
  assert.ok(isAddress(payTo) && !/^0x0{40}$/i.test(payTo));
  const payer = privateKeyToAccount(generatePrivateKey());
  assert.notEqual(payer.address.toLowerCase(), payTo.toLowerCase());
  const rpc = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });
  stage = 'testnet RPC chain ID';
  assert.equal(await rpc.getChainId(), 84532);
  const facilitator = createFacilitatorClient({
    ...config, CDP_FACILITATOR_URL: 'https://api.cdp.coinbase.com/platform/v2/x402',
  });
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: payer });
  const requirement = {
    scheme: 'exact', network, amount: '150000', asset: chain.usdcAddress, payTo,
    maxTimeoutSeconds: 120, extra: { ...chain.eip712Domain },
  };
  stage = 'testnet faucet';
  const requestHost = 'api.cdp.coinbase.com';
  const requestPath = '/platform/v2/evm/faucet';
  const jwt = await generateJwt({ apiKeyId: config.CDP_API_KEY_ID,
    apiKeySecret: config.CDP_API_KEY_SECRET, requestHost, requestPath, requestMethod: 'POST' });
  const faucet = await fetch('https://' + requestHost + requestPath, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify({ address: payer.address, network: 'base-sepolia', token: 'usdc' }),
  });
  if (!faucet.ok) {
    stage += ' HTTP ' + faucet.status;
    throw new Error();
  }
  stage = 'testnet funding receipt';
  const { transactionHash } = await faucet.json();
  assert.match(transactionHash, /^0x[0-9a-f]{64}$/i);
  const funded = await rpc.waitForTransactionReceipt({ hash: transactionHash, timeout: 90000 });
  assert.equal(funded.status, 'success');
  stage = 'testnet payload';
  const payload = await client.createPaymentPayload({ x402Version: 2,
    resource: { url: 'https://example.invalid/api/company', description: 'CI', mimeType: 'application/json' },
    accepts: [requirement] });
  assert.equal(payload.accepted.network, network);
  stage = 'CDP verify';
  const verified = await facilitator.verify(payload, requirement);
  assert.equal(verified.isValid, true);
  stage = 'CDP settle';
  const settlement = await facilitator.settle(payload, requirement);
  assert.equal(settlement.success, true);
  assert.equal(settlement.network, network);
  stage = 'USDC transfer receipt';
  const receipt = await rpc.waitForTransactionReceipt({ hash: settlement.transaction, timeout: 90000 });
  assert.equal(receipt.status, 'success');
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs });
  assert.ok(transfers.some(({ address, args }) => address.toLowerCase() === chain.usdcAddress.toLowerCase()
    && args.from.toLowerCase() === payer.address.toLowerCase()
    && args.to.toLowerCase() === payTo.toLowerCase() && args.value === 150000n));
  process.stdout.write('Base Sepolia only: CDP verification, settlement and transfer receipt confirmed.\\n');
}

run().catch(() => {
  console.error('Base Sepolia validation failed at ' + stage);
  process.exitCode = 1;
});
