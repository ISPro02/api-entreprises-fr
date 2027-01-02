'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chargeLocalBudget } = require('../../src/mcp/localBudget');

test('interrupted budget write blocks further charges until manual reconciliation', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-recovery-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const payer = '0x' + 'a'.repeat(40);
  const charge = { payer, chainId: 84532, amount: 3n, limit: 10n };
  chargeLocalBudget(charge, home);
  const file = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
  const lock = file + '.lock';
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, 'next'), '6\n', { mode: 0o600 });
  assert.throws(() => chargeLocalBudget(charge, home), /unavailable or locked/i);
  assert.equal(fs.readFileSync(file, 'utf8'), '3\n');
  assert.equal(fs.readFileSync(path.join(lock, 'next'), 'utf8'), '6\n');
  // Simulate offline operator reconciliation, retaining the larger amount.
  fs.renameSync(path.join(lock, 'next'), file);
  fs.rmdirSync(lock);
  chargeLocalBudget(charge, home);
  assert.equal(fs.readFileSync(file, 'utf8'), '9\n');
  assert.throws(() => chargeLocalBudget(charge, home), /budget exceeded/i);
  assert.equal(fs.readFileSync(file, 'utf8'), '9\n');
});

test('persistent budget isolates payer and chain while normalizing address case', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-isolation-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const payer = '0x' + 'a'.repeat(40);
  const charge = { payer, chainId: 84532, amount: 6n, limit: 10n };
  chargeLocalBudget(charge, home);
  assert.throws(() => chargeLocalBudget({ ...charge, payer: '0x' + 'A'.repeat(40) }, home), /budget exceeded/i);
  chargeLocalBudget({ ...charge, chainId: 8453 }, home);
  chargeLocalBudget({ ...charge, payer: '0x' + 'b'.repeat(40) }, home);
  assert.throws(() => chargeLocalBudget(charge, home), /budget exceeded/i);
});
