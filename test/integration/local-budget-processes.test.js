'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);
const modulePath = require.resolve('../../src/mcp/localBudget');
const payer = '0x' + '1'.repeat(40);

test('independent processes cannot overspend persistent budget', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-'));
  const worker = `
    const { chargeLocalBudget } = require(process.argv[1]);
    try {
      chargeLocalBudget({ payer: process.argv[3], chainId: 84532, amount: 1n, limit: 3n }, process.argv[2]);
      process.stdout.write('accepted');
    } catch (error) {
      if (error.code !== 'PAYMENT_POLICY_VIOLATION') throw error;
      process.stdout.write('rejected');
    }
  `;
  const charge = async () => (await run(process.execPath, ['-e', worker, modulePath, home, payer], { timeout: 10000 })).stdout;
  try {
    assert.equal(await charge(), 'accepted');
    const results = await Promise.all(Array.from({ length: 8 }, charge));
    const accepted = 1 + results.filter((value) => value === 'accepted').length;
    assert.ok(accepted <= 3);
    const file = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
    assert.equal(BigInt(fs.readFileSync(file, 'utf8').trim()), BigInt(accepted));
    for (let i = accepted; i < 3; i++) assert.equal(await charge(), 'accepted');
    assert.equal(await charge(), 'rejected');
    assert.equal(fs.readFileSync(file, 'utf8'), '3\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
