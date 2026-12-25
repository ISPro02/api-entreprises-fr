'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PaymentPolicyError } = require('../utils/errors');

// Only the local stdio signer uses this store. All processes for a payer and
// chain must share the same private home directory on a local filesystem.
function chargeLocalBudget({ payer, chainId, amount, limit }, home = os.homedir()) {
  if (!/^0x[0-9a-f]{40}$/i.test(payer) || !Number.isSafeInteger(chainId) ||
      typeof amount !== 'bigint' || typeof limit !== 'bigint' || amount <= 0n ||
      !path.isAbsolute(home)) throw new PaymentPolicyError('Invalid local budget parameters.');
  const dir = path.join(home, '.mcp-entreprises-fr');
  const file = path.join(dir, chainId + '-' + payer.toLowerCase() + '.spent');
  const lock = file + '.lock';
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.getuid &&
        (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new Error();
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new PaymentPolicyError('Local payment budget unavailable or locked.');
  }

  let writing = false;
  try {
    let spent = 0n;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 80) throw new Error();
      const raw = fs.readFileSync(file, 'utf8');
      if (!/^[0-9]+\n$/.test(raw)) throw new Error();
      spent = BigInt(raw.trim());
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PaymentPolicyError('Unreadable local payment budget.');
    }
    if (spent + amount > limit) throw new PaymentPolicyError('Persistent payment budget exceeded.');
    writing = true;
    const tmp = path.join(lock, 'next');
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, String(spent + amount) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(dir, 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
    writing = false;
  } finally {
    // An ambiguous write leaves a lock for manual reconciliation.
    if (!writing) fs.rmdirSync(lock);
  }
}

module.exports = { chargeLocalBudget };
