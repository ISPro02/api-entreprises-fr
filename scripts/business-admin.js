'use strict';

const { Pool } = require('pg');
const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const { readSecret } = require('../src/config/business');
const { withTransaction } = require('../src/database/pool');
const { runMigrations } = require('../src/database/migrate');
const { UsersRepository } = require('../src/database/repositories/usersRepo');
const { generateApiKey, hashApiKey } = require('../src/utils/crypto');

async function migrate(pool, pepper) {
  const password = readSecret('/run/business/password');
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error();
  await runMigrations(pool);
  await withTransaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(42024002)');
    await db.query('CREATE TABLE IF NOT EXISTS business_installation (id boolean PRIMARY KEY CHECK(id), marker text NOT NULL)');
    const marker = hashApiKey('business-installation-v1', pepper);
    await db.query('INSERT INTO business_installation VALUES (true, $1) ON CONFLICT DO NOTHING', [marker]);
    const setup = await db.query('SELECT marker FROM business_installation WHERE id');
    if (setup.rows[0].marker !== marker) throw new Error();

    // Pass the password as a bound value. Never interpolate it into a client query or print errors.
    await db.query("SELECT set_config('business.password', $1, true)", [password]);
    await db.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='business_reader') THEN
          EXECUTE format('CREATE ROLE business_reader LOGIN PASSWORD %L', current_setting('business.password'));
        END IF;
      END $$;
      REVOKE ALL ON DATABASE entreprises FROM PUBLIC;
      GRANT CONNECT ON DATABASE entreprises TO business_reader;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO business_reader;
      GRANT SELECT (id, status, email) ON users TO business_reader;
      GRANT SELECT (id, status, name, user_id, stripe_customer_id) ON accounts TO business_reader;
      GRANT SELECT (id, account_id, key_hash, key_prefix, status, expires_at, scopes), UPDATE(last_used_at)
        ON api_keys TO business_reader;
      GRANT INSERT ON api_usage TO business_reader;
    `);
  });
}

async function changeKey(pool, pepper, action, email) {
  if (action === 'issue') {
    const users = new UsersRepository(pool, pepper);
    const created = await users.createUserWithAccountAndApiKey({ email, scopes: ['company:read'] });
    return created.apiKey;
  }
  return withTransaction(pool, async (db) => {
    const { rows } = await db.query(`
      SELECT a.id FROM accounts a JOIN users u ON a.user_id=u.id
      WHERE u.email=$1 AND u.status='active' AND a.status='active' FOR UPDATE OF a
    `, [email]);
    if (rows.length !== 1) throw new Error();
    const id = rows[0].id;
    await db.query("UPDATE api_keys SET status='revoked', revoked_at=now() WHERE account_id=$1 AND status='active'", [id]);
    await db.query(`INSERT INTO audit_logs(id,actor_type,actor_id,action,resource_type,resource_id)
      VALUES ($1,'admin','business-cli',$2,'account',$3)`, [randomUUID(), 'keys.' + action, id]);
    if (action === 'revoke') return;
    const { apiKey, keyPrefix } = generateApiKey();
    await db.query(`INSERT INTO api_keys(id,account_id,key_prefix,key_hash,scopes)
      VALUES ($1,$2,$3,$4,ARRAY['company:read'])`, [randomUUID(), id, keyPrefix, hashApiKey(apiKey, pepper)]);
    return apiKey;
  });
}

async function main() {
  const [action, input, ...extra] = process.argv.slice(2);
  if (process.env.API_EDITION !== 'business' || extra.length ||
      !['migrate', 'issue', 'rotate', 'revoke'].includes(action)) throw new Error();
  const pepper = readSecret('/run/business/pepper');
  const pool = new Pool({
    host: '/var/run/postgresql', port: 5432, database: 'entreprises', user: 'postgres',
    password: readSecret('/run/owner/password'), ssl: false, connectionTimeoutMillis: 5000,
  });
  try {
    if (action === 'migrate') return await migrate(pool, pepper);
    const email = z.string().email().max(320).parse(input).toLowerCase();
    const key = await changeKey(pool, pepper, action, email);
    if (key) process.stdout.write(key + '\n');
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error('Business administration failed. Check arguments, volume pairing and database readiness.');
  process.exitCode = 1;
});
