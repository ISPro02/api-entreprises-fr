'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NETWORK_BY_ID } = require('../../src/config/constants');
const { chargeLocalBudget } = require('../../src/mcp/localBudget');

test('persistent budget isolates Base and Base Sepolia and survives repeated calls', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-chain-'));
  try {
    const payer = '0x' + '1'.repeat(40);
    const main = NETWORK_BY_ID['eip155:8453'].chainId;
    const sandbox = NETWORK_BY_ID['eip155:84532'].chainId;
    assert.equal(main, 8453);
    assert.equal(sandbox, 84532);
    const charge = (chainId) => chargeLocalBudget({ payer, chainId, amount: 150000n, limit: 150000n }, home);
    charge(sandbox);
    assert.throws(() => charge(sandbox), /Persistent payment budget exceeded/);
    charge(main);
    assert.throws(() => charge(main), /Persistent payment budget exceeded/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
