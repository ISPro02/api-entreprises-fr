'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chargeLocalBudget } = require('../../src/mcp/localBudget');

test('persistent budget prevents overspending across concurrent processes and isolates chains', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-race-'));
  const payer = '0x' + 'ab'.repeat(20);
  const params = { payer, chainId: 84532, amount: 150000n, limit: 150000n };
  const modulePath = require.resolve('../../src/mcp/localBudget');
  const code = `
    try {
      require(process.argv[1]).chargeLocalBudget({
        payer: process.argv[2], chainId: 84532, amount: 150000n, limit: 150000n
      }, process.argv[3]);
    } catch (error) {
      if (!/locked|exceeded/.test(error.message)) throw error;
      process.exitCode = 2;
    }
  `;
  try {
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', code, modulePath, payer, home], {
          stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('close', resolve);
      })
    ));
    assert.equal(results.filter(code => code === 0).length, 1);
    assert.equal(results.filter(code => code === 2).length, 11);
    assert.throws(() => chargeLocalBudget(params, home), /exceeded/);
    chargeLocalBudget({ ...params, chainId: 8453 }, home);
    for (const chainId of [8453, 84532]) {
      const file = path.join(home, '.mcp-entreprises-fr', chainId + '-' + payer + '.spent');
      assert.equal(fs.readFileSync(file, 'utf8'), '150000\n');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('persistent budget fails closed on corrupt ledger and abandoned lock', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-recovery-'));
  const payer = '0x' + 'cd'.repeat(20);
  const params = { payer, chainId: 84532, amount: 1n, limit: 3n };
  const file = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
  try {
    chargeLocalBudget(params, home);
    fs.writeFileSync(file, 'invalid\n');
    assert.throws(() => chargeLocalBudget(params, home), /Unreadable/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'invalid\n');
    fs.writeFileSync(file, '1\n');
    fs.mkdirSync(file + '.lock');
    assert.throws(() => chargeLocalBudget(params, home), /locked/);
    assert.equal(fs.readFileSync(file, 'utf8'), '1\n');
    fs.rmdirSync(file + '.lock');
    chargeLocalBudget(params, home);
    assert.equal(fs.readFileSync(file, 'utf8'), '2\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
