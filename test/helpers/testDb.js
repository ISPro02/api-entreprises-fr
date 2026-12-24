'use strict';
const { newDb } = require('pg-mem');
const { Pool } = require('pg');
const { randomUUID } = require('node:crypto');
const { runMigrations } = require('../../src/database/migrate');

async function createTestDatabase() {
  // Dedicated test database only; each test owns an isolated schema.
  if (process.env.TEST_DATABASE_URL) {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!url.pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must target a database ending in _test');
    const schema = 'test_' + randomUUID().replace(/-/g, '');
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: url.href, options: `-c search_path=${schema}` });
    const close = async () => { await pool.end(); try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); } };
    try { await runMigrations(pool); } catch (err) { await close(); throw err; }
    return { pool, close };
  }
  const db = newDb({ autoCreateForeignKeyIndices: true });
  const pool = new (db.adapters.createPg().Pool)();
  await runMigrations(pool, { useAdvisoryLock: false });
  return { db, pool, close: () => pool.end() };
}
module.exports = { createTestDatabase };
