// Database pool. Production: PostgreSQL via DATABASE_URL (Supabase session
// pooler on Render). Tests: PG_MEM=1 uses an in-memory Postgres (pg-mem)
// with the same schema, so the full API can be smoke-tested with no server.
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let pool = null;
let schemaDone = false;

function getPool() {
  if (pool) return pool;
  if (process.env.PG_MEM === '1') {
    const { newDb } = require('pg-mem');
    const db = newDb();
    const { Pool: MemPool } = db.adapters.createPg();
    pool = new MemPool();
    return pool;
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set. See .env.example.');
  const useSsl = process.env.DATABASE_SSL !== 'false';
  pool = new Pool({
    connectionString: url,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 5,
  });
  return pool;
}

// Apply schema.sql (idempotent — safe to run on every boot).
async function runSchema() {
  if (schemaDone) return;
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await getPool().query(sql);
  schemaDone = true;
}

// Run fn(client) inside a transaction. Rolls back on any error.
async function withTx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const num = (v) => (v === null || v === undefined ? 0 : parseFloat(v));

module.exports = { getPool, runSchema, withTx, num };
