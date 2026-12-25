'use strict';

// The build stage uses only the reviewed subset of the shared lockfile.
// Never run against the working copy. A second check inspects the actual install.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const blocked = /^(?:@coinbase\/|@x402\/|viem$|stripe$)/;
const direct = [
  '@modelcontextprotocol/sdk', 'cors', 'dotenv', 'express', 'express-rate-limit',
  'helmet', 'lru-cache', 'pg', 'pino', 'pino-http', 'zod',
];
const known = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause',
  '0BSD', 'BlueOak-1.0.0', 'CC0-1.0', 'Unlicense', 'Python-2.0', 'PostgreSQL']);

function prepare() {
  assert.equal(process.cwd(), '/build');
  const root = require('/build/package.json');
  assert.ok(direct.every((name) => root.dependencies[name]));
  root.dependencies = Object.fromEntries(direct.map((name) => [name, root.dependencies[name]]));
  delete root.devDependencies;
  root.private = true;
  fs.writeFileSync('package.json', JSON.stringify(root));
}

function inventory() {
  const modules = [];
  function scan(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      assert.ok(entry.isDirectory(), 'Unexpected entry in npm installation');
      const folder = path.join(dir, entry.name);
      if (entry.name.startsWith('@')) {
        scan(folder);
        continue;
      }
      const { name, version, license } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
      assert.ok(name && version && !blocked.test(name), 'Unexpected or payment dependency');
      const files = fs.readdirSync(folder, { withFileTypes: true })
        .filter((file) => file.isFile() && /^(?:licen[cs]e|copying|notice|copyright)(?:[. _-]|$)/i.test(file.name))
        .map((file) => path.join(folder, file.name)).sort();
      // Some Node packages ship their full MIT text in the README.
      if (license === 'MIT' && !files.some((file) => /^(?:licen[cs]e|copying)/i.test(path.basename(file)))) {
        for (const info of fs.readdirSync(folder, { withFileTypes: true })) {
          if (!info.isFile() || !/^readme(?:\.md)?$/i.test(info.name)) continue;
          const file = path.join(folder, info.name);
          const document = fs.readFileSync(file, 'utf8').replace(/\s+/g, ' ');
          if (/copyright/i.test(document) && /permission is hereby granted, free of charge/i.test(document)
              && /the above copyright notice/i.test(document) && /without warranty of any kind/i.test(document)) {
            files.push(file);
          }
        }
      }
      const review = [];
      if (!known.has(license)) review.push('inspect license expression');
      if (!files.some((file) => /^(?:licen[cs]e|copying|readme)/i.test(path.basename(file)))) review.push('locate full notice');
      modules.push({ name, version, license: license || null, folder, files, review });
      scan(path.join(folder, 'node_modules'));
    }
  }
  scan('node_modules');
  assert.ok(direct.every((name) => modules.some((m) => m.name === name)));
  modules.sort((a, b) => a.folder.localeCompare(b.folder));
  fs.writeFileSync('business-dependencies.json', JSON.stringify(modules, null, 2) + '\n');
  const review = modules.filter((m) => m.review.length);
  console.log('Business runtime packages:', modules.length, 'manual notice checks:', review.length);
  for (const m of review) console.log('License review:', m.name, m.version, m.license, m.review.join(', '));
}

if (process.argv[2] === 'prepare') prepare();
else inventory();
