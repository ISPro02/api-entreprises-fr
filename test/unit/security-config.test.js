'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createPool } = require('../../src/database/pool');
const { createApp } = require('../../src/app');
const { loadConfig } = require('../../src/config/env');
const { loadMcpConfig } = require('../../src/mcp/server');

const staging = {
  NODE_ENV: 'production', NETWORK: 'base-sepolia', ALLOW_TESTNET_IN_PRODUCTION: 'true',
  PUBLIC_BASE_URL: 'https://staging.example.invalid', API_KEY_PEPPER: 'x'.repeat(40),
  X402_PAY_TO: '0x1111111111111111111111111111111111111111',
};

it('requires a durable store and a nonzero recipient at production startup', () => {
  assert.throws(() => createApp({ env: staging }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ ...staging, X402_PAY_TO: '0x' + '0'.repeat(40) }), /X402_PAY_TO/);
});

it('keeps strict TLS for remote Postgres even with Neon URL options', async () => {
  const base = 'postgresql://test@db.example.invalid/example';
  const pool = createPool({ DATABASE_URL: base + '?sslmode=require&channel_binding=require' });
  try {
    assert.equal(pool.options.ssl.rejectUnauthorized, true);
    assert.ok(!new URL(pool.options.connectionString).searchParams.has('sslmode'));
    assert.equal(new URL(pool.options.connectionString).searchParams.get('channel_binding'), 'require');
  } finally {
    await pool.end();
  }
  for (const option of ['sslmode=disable', 'ssl=false', 'sslmode=require&sslmode=prefer']) {
    assert.throws(() => createPool({ DATABASE_URL: base + '?' + option }), /TLS/);
  }
  assert.throws(() => createPool({ DATABASE_URL: 'invalid-private-marker' }),
    e => !e.message.includes('private-marker') && !e.cause);
});

it('does not trust forwarded addresses by default', () => {
  assert.equal(loadConfig(staging).TRUST_PROXY, false);
  assert.equal(loadConfig({ ...staging, TRUST_PROXY: 'invalid' }).TRUST_PROXY, false);
  assert.equal(loadConfig({ ...staging, TRUST_PROXY: '1' }).TRUST_PROXY, 1);
});

it('restricts authenticated CDP requests to the configured Coinbase endpoint', () => {
  assert.throws(() => loadConfig({ ...staging, CDP_API_KEY_ID: 'test',
    CDP_API_KEY_SECRET: 'test', CDP_FACILITATOR_URL: 'https://other.invalid' }),
  /CDP_FACILITATOR_URL/);
});

it('requires a single MCP billing source', () => {
  assert.throws(() => loadMcpConfig({ API_BASE_URL: 'https://api.example.invalid',
    API_KEY: 'test', X_PAYMENT: 'test' }), /un seul mode/);
});
