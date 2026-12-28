'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chargeLocalBudget } = require('../../src/mcp/localBudget');

test('persistent budget isolates payer and chain and rejects corrupt state', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-isolation-'));
  const payer = '0x' + 'a'.repeat(40);
  const other = '0x' + 'b'.repeat(40);
  const charge = (p, chainId) => chargeLocalBudget({ payer: p, chainId, amount: 1n, limit: 1n }, home);
  try {
    charge(payer, 84532);
    assert.throws(() => charge(payer.toUpperCase().replace('0X', '0x'), 84532), /budget exceeded/i);
    charge(other, 84532);
    charge(payer, 8453);
    const file = path.join(home, '.mcp-entreprises-fr', `84532-${payer}.spent`);
    fs.writeFileSync(file, 'corrupt\n');
    assert.throws(() => charge(payer, 84532), /unreadable/i);
    assert.equal(fs.readFileSync(file, 'utf8'), 'corrupt\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('persistent budget rejects invalid chain IDs without creating state', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-invalid-chain-'));
  const payer = '0x' + 'a'.repeat(40);
  try {
    for (const chainId of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '84532']) {
      assert.throws(() => chargeLocalBudget({ payer, chainId, amount: 1n, limit: 1n }, home), /invalid local budget parameters/i);
    }
    assert.deepEqual(fs.readdirSync(home), []);
    chargeLocalBudget({ payer, chainId: 84532, amount: 1n, limit: 1n }, home);
    assert.throws(() => chargeLocalBudget({ payer, chainId: 84532, amount: 1n, limit: 1n }, home), /budget exceeded/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
