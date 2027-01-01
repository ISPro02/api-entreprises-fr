'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const modulePath = require.resolve('../../src/mcp/localBudget');
const payer = '0x' + 'a'.repeat(40);
const worker = `
const { chargeLocalBudget } = require(process.argv[1]);
try {
  chargeLocalBudget({ payer: process.argv[3], chainId: 84532, amount: 1n, limit: 1n }, process.argv[2]);
  process.exitCode = 0;
} catch (error) {
  if (error.constructor.name !== 'PaymentPolicyError') throw error;
  process.exitCode = 2;
}
`;

function attempt(home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', worker, modulePath, home, payer], {
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal || ![0, 2].includes(code)) reject(new Error('Unexpected worker exit: ' + code));
      else resolve(code);
    });
  });
}

test('concurrent processes cannot exceed the persistent Sepolia budget', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-budget-contention-'));
  try {
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => attempt(home)));
    assert.equal(outcomes.filter((code) => code === 0).length, 1);
    assert.equal(await attempt(home), 2);
    const file = path.join(home, '.mcp-entreprises-fr', '84532-' + payer + '.spent');
    assert.equal(fs.readFileSync(file, 'utf8'), '1\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
