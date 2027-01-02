'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const { NETWORK_BY_ID } = require('../../src/config/constants');
const budgetModule = require.resolve('../../src/mcp/localBudget');

test('persistent budget never overspends under independent process contention', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-race-'));
  const payer = '0x' + 'a'.repeat(40);
  const chainId = NETWORK_BY_ID['eip155:84532'].chainId;
  assert.equal(chainId, 84532);
  const worker = `
    const { chargeLocalBudget } = require(${JSON.stringify(budgetModule)});
    const [home, payer, chain] = process.argv.slice(1);
    try {
      chargeLocalBudget({ payer, chainId: Number(chain), amount: 1n, limit: 3n }, home);
      process.stdout.write('accepted');
    } catch (error) {
      if (!/budget/i.test(error.message)) throw error;
      process.stdout.write('rejected');
    }
  `;
  try {
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      run(process.execPath, ['-e', worker, home, payer, String(chainId)])));
    const accepted = results.filter(({ stdout }) => stdout === 'accepted').length;
    assert.ok(accepted >= 1 && accepted <= 3);
    assert.ok(results.every(({ stdout }) => ['accepted', 'rejected'].includes(stdout)));
    const file = path.join(home, '.mcp-entreprises-fr', chainId + '-' + payer + '.spent');
    assert.equal(BigInt(fs.readFileSync(file, 'utf8')), BigInt(accepted));
    for (let i = accepted; i < 3; i++) {
      assert.equal((await run(process.execPath, ['-e', worker, home, payer, String(chainId)])).stdout, 'accepted');
    }
    assert.equal((await run(process.execPath, ['-e', worker, home, payer, String(chainId)])).stdout, 'rejected');
    assert.equal(BigInt(fs.readFileSync(file, 'utf8')), 3n);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
