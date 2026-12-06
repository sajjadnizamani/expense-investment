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
  // Serverless containers are frozen and thawed between invocations; an idle
  // client can die while frozen. Without a listener, pg re-throws that as an
  // uncaught 'error' event and crashes the container. The pool already drops
  // the dead client; just swallow the event.
  pool.on('error', (err) => {
    console.error('idle pg client error (discarded):', err && err.message);
  });
  return pool;
}

// Apply schema.sql (idempotent — safe to run on every boot).
async function runSchema() {
  if (schemaDone) return;
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await getPool().query(sql);
  schemaDone = true;
  await convertGoldHoldings(getPool());
  await topUpSupply(getPool());
}

// The root / house account: the FIRST account with no referrer
// (referred_by_id IS NULL) — the admin's own account (ABC,
// EXP-6CV2E3). It holds the unissued tokens and is the counterparty
// for every win, bonus, loss and fee (see topUpSupply). `client` is
// either the pool or a transaction client — both expose .query.
async function getRootAccount(client) {
  const c = client || getPool();
  return c.query('SELECT id, atm_xp, cash_xp, game_xp FROM accounts WHERE referred_by_id IS NULL ORDER BY id ASC LIMIT 1');
}

// Fixed supply 10,000 XP (owner order 2026-12-06): total supply =
// sum of every account's ATM + Cash + open position margins. No XP
// is ever created — every movement is a transfer between accounts,
// and the root/house account holds whatever is unissued. One-time,
// idempotent migration: if the total is BELOW 10,000, credit the
// root account's ATM with the difference so the total is exactly
// 10,000. If it is ABOVE 10,000, take NOTHING from members — log a
// warning and store it in owner_settings ('supply_overage') so the
// supply card can surface it for the owner to decide. If there is no
// root account yet (fresh install, before the owner creates it),
// nothing is credited — the next boot after the root exists tops up.
async function topUpSupply(pool) {
  const p = pool || getPool();
  try {
    const root = await getRootAccount(p);
    if (!root.rows.length) return { toppedUp: 0, reason: 'no_root_account' };
    const totals = await p.query(
      `SELECT COALESCE(SUM(atm_xp),0) + COALESCE(SUM(cash_xp),0) + COALESCE(SUM(game_xp),0) AS balances,
              (SELECT COALESCE(SUM(margin_xp),0) FROM positions WHERE status = 'open') AS margins
       FROM accounts`
    );
    const total = round2(num(totals.rows[0].balances) + num(totals.rows[0].margins));
    if (total < 10000) {
      const diff = round2(10000 - total);
      await withTx(async (c) => {
        const r = await c.query('SELECT atm_xp FROM accounts WHERE id = $1', [root.rows[0].id]);
        const after = round2(num(r.rows[0].atm_xp) + diff);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [after, root.rows[0].id]);
        await c.query(
          `INSERT INTO token_ledger (account_id, kind, amount, wallet, balance_after, note)
           VALUES ($1,'supply_topup',$2,'atm',$3,$4)`,
          [root.rows[0].id, diff, after, 'Fixed-supply top-up: total supply set to 10,000 XP']
        );
      });
      await p.query("DELETE FROM owner_settings WHERE key = 'supply_overage'");
      return { toppedUp: diff, total: 10000 };
    }
    if (total > 10000) {
      console.warn('supply overage: total XP is ' + total + ' (fixed supply 10,000) — nothing taken from members');
      await p.query(
        `INSERT INTO owner_settings (key, value) VALUES ('supply_overage', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [String(total)]
      );
      return { toppedUp: 0, total, overage: total };
    }
    await p.query("DELETE FROM owner_settings WHERE key = 'supply_overage'");
    return { toppedUp: 0, total };
  } catch (e) {
    console.error('supply top-up failed', e && e.message);
    return { toppedUp: 0, error: String((e && e.message) || e) };
  }
}

// One-time gold conversion (2026-12-06): Gold vs XP trading was removed;
// every account still holding gold gets it converted to XP at the last
// saved gold price (price_cache 'gold' usdPerOz + 'usdpkr' + 'xp' xpPkr).
// Idempotent: converted accounts have gold_grams = 0, so a later run
// touches zero rows. If no saved gold price exists, holdings are left
// untouched (never silently zeroed) and convert on a later run once a
// price is saved. Plain SQL only, so it works on Postgres and pg-mem.
async function convertGoldHoldings(pool) {
  const p = pool || getPool();
  try {
    const gold = await p.query("SELECT value_json FROM price_cache WHERE key = 'gold'");
    const usd = await p.query("SELECT value_json FROM price_cache WHERE key = 'usdpkr'");
    const xp = await p.query("SELECT value_json FROM price_cache WHERE key = 'xp'");
    const usdPerOz = gold.rows.length ? parseFloat(gold.rows[0].value_json.usdPerOz) : null;
    const usdPkr = usd.rows.length ? parseFloat(usd.rows[0].value_json.usdPkr) : null;
    const xpPkr = xp.rows.length ? parseFloat(xp.rows[0].value_json.xpPkr) : null;
    if (!usdPerOz || !usdPkr || !xpPkr) return { converted: 0, skipped: true };
    const xpPerGram = Math.round(((usdPerOz / 31.1035) * usdPkr / xpPkr) * 100) / 100;
    if (!xpPerGram || xpPerGram <= 0) return { converted: 0, skipped: true };
    const holders = await p.query('SELECT id, gold_grams, atm_xp FROM accounts WHERE gold_grams > 0');
    let converted = 0;
    for (const h of holders.rows) {
      const credit = Math.round(parseFloat(h.gold_grams) * xpPerGram * 100) / 100;
      const newAtm = Math.round((parseFloat(h.atm_xp) + credit) * 100) / 100;
      // House-funded (fixed supply 10,000 — no minting): the converted
      // XP comes out of the root/house account's ATM. If there is no
      // root account yet, or the house cannot cover it, the holding is
      // left untouched (never silently zeroed) and converts on a later
      // run once the house is funded.
      const root = await getRootAccount(p);
      if (!root.rows.length || num(root.rows[0].atm_xp) < credit) {
        return { converted, skipped: true, reason: 'house_insufficient' };
      }
      await withTx(async (c) => {
        const r = await c.query('SELECT atm_xp FROM accounts WHERE id = $1', [root.rows[0].id]);
        const rootAfter = round2(num(r.rows[0].atm_xp) - credit);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
        await c.query('UPDATE accounts SET atm_xp = $1, gold_grams = 0 WHERE id = $2', [newAtm, h.id]);
        await c.query(
          `INSERT INTO token_ledger (account_id, kind, amount, wallet, balance_after, note)
           VALUES ($1,'gold_converted',$2,'atm',$3,$4)`,
          [h.id, credit, newAtm, 'Gold holdings converted to XP at ' + xpPerGram + ' XP/g']
        );
      });
      converted++;
    }
    return { converted, xpPerGram };
  } catch (e) {
    console.error('gold conversion failed', e && e.message);
    return { converted: 0, error: String(e && e.message || e) };
  }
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
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// Account status tag (owner rule, 2026-12-06). Priority:
// withdraw (blue) > active (green) > verified (colourless) > unverified (no tag).
// active = verified AND holds XP (ATM + Cash > 0).
// withdraw = a withdrawal is currently in progress (pending / awaiting_member_otp).
function statusTagFor(account, hasPendingWithdrawal) {
  if (!account.verified) return null;
  if (hasPendingWithdrawal) return 'withdraw';
  if (num(account.atm_xp) + num(account.cash_xp) + num(account.game_xp) > 0) return 'active';
  return 'verified';
}

module.exports = { getPool, runSchema, convertGoldHoldings, topUpSupply, getRootAccount, withTx, num, round2, statusTagFor };
