'use strict';

// Runs once in an isolated container with two private Docker volumes.
const { existsSync, writeFileSync, readFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { readSecret } = require('../src/config/business');

function init() {
  const paths = ['/run/owner/password', '/run/business/password', '/run/business/pepper'];
  const restoring = process.argv[2] === 'restore';
  if (restoring && paths.some(existsSync)) throw new Error();
  if (!paths.some(existsSync)) {
    const pepper = restoring ? readFileSync(0, 'utf8').trim() : randomBytes(32).toString('hex');
    if (!/^[a-f0-9]{64}$/.test(pepper)) throw new Error();
    for (const path of paths) {
      // Only mounted in the services which need these files. Consumers run under different UIDs.
      const secret = path.endsWith('/pepper') ? pepper : randomBytes(32).toString('hex');
      writeFileSync(path, secret + '\n', { flag: 'wx', mode: 0o444 });
    }
  }
  const values = paths.map(readSecret);
  if (new Set(values).size !== values.length || !values.every((s) => /^[a-f0-9]{64}$/.test(s))) {
    throw new Error();
  }
}

try {
  init();
} catch {
  console.error('Business secret volumes incomplete. Restore the matching volumes before starting.');
  process.exitCode = 1;
}
