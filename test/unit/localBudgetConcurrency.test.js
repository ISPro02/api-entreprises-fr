'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

test('concurrent local signers cannot exceed a shared persistent budget', { timeout: 30000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-concurrent-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const modulePath = require.resolve('../../src/mcp/localBudget');
  const payer = '0x' + 'a'.repeat(40);
  const worker = `
    const { chargeLocalBudget } = require(process.argv[1]);
    let accepted = 0;
    for (let i = 0; i < 20; i++) {
      try {
        chargeLocalBudget({ payer: process.argv[3], chainId: 84532, amount: 1n, limit: 17n }, process.argv[2]);
        accepted++;
      } catch (error) {
        if (!/unavailable or locked|budget exceeded/i.test(error.message)) throw error;
      }
    }
    process.stdout.write(String(accepted));
  `;
  const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () =>
    run(process.execPath, ['-e', worker, modulePath, home, payer], { timeout: 20000 })
  ));
  const counts = outcomes.map((outcome) => {
    assert.equal(outcome.status, 'fulfilled', String(outcome.reason));
    assert.match(outcome.value.stdout, /^\d+$/);
    return Number(outcome.value.stdout);
  });
  const accepted = counts.reduce((a, b) => a + b, 0);
  assert.ok(accepted > 0 && accepted <= 17);
  const file = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
  assert.equal(BigInt(fs.readFileSync(file, 'utf8')), BigInt(accepted));
  assert.equal(fs.existsSync(file + '.lock'), false);
  const { chargeLocalBudget } = require(modulePath);
  assert.throws(() => chargeLocalBudget({ payer, chainId: 84532, amount: BigInt(18 - accepted), limit: 17n }, home), /budget exceeded/i);
});
