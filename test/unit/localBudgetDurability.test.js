'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chargeLocalBudget } = require('../../src/mcp/localBudget');

const charge = { payer: '0x' + 'a'.repeat(40), chainId: 84532, amount: 3n, limit: 10n };

test('syncs the home directory before allowing a payment from a new budget', {
  skip: process.platform === 'win32',
}, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-durability-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const homeInode = fs.statSync(home).ino;
  const syncs = [];
  const original = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', fd => {
    syncs.push(fs.fstatSync(fd).ino);
    return original(fd);
  });
  chargeLocalBudget(charge, home);
  assert.equal(syncs[0], homeInode);
  assert.equal(fs.readFileSync(path.join(home, '.mcp-entreprises-fr',
    '84532-' + charge.payer + '.spent'), 'utf8'), '3\n');
});

test('refuses to release a payment if persistence of the budget directory fails', {
  skip: process.platform === 'win32',
}, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-sync-failure-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const homeInode = fs.statSync(home).ino;
  const original = fs.fsyncSync;
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).ino === homeInode) throw new Error('simulated fsync failure');
    return original(fd);
  });
  assert.throws(() => chargeLocalBudget(charge, home), /unavailable or locked/);
  const file = path.join(home, '.mcp-entreprises-fr', '84532-' + charge.payer + '.spent');
  assert.equal(fs.existsSync(file), false);
  mock.mock.restore();
  chargeLocalBudget(charge, home);
  assert.equal(fs.readFileSync(file, 'utf8'), '3\n');
});
