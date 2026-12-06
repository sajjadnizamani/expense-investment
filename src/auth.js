// Auth helpers: PIN hashing, sessions, PIN-block security.
// The owner's PIN is NEVER stored in code or in the database. It comes only
// from the ADMIN_PIN environment variable (set in Render -> Environment).
// It is hashed in memory at boot and never logged.
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

let ownerPinHash = null; // bcrypt hash of ADMIN_PIN, memory only
let ownerPinChecked = false;

function getOwnerPinHash() {
  if (!ownerPinChecked) {
    ownerPinChecked = true;
    const pin = process.env.ADMIN_PIN;
    if (pin) ownerPinHash = bcrypt.hashSync(pin, 10);
  }
  return ownerPinHash;
}

function ownerPinConfigured() {
  return !!getOwnerPinHash();
}

async function hashPin(pin) {
  return bcrypt.hash(pin, 10);
}

async function verifyPin(pin, hash) {
  if (!pin || !hash) return false;
  return bcrypt.compare(pin, hash);
}

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function newCode() {
  // 6-digit code, first digit never 0.
  return String(crypto.randomInt(100000, 1000000));
}

function newReferralCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[crypto.randomInt(chars.length)];
  return 'EXP-' + out;
}

async function createSession(pool, accountId, kind, days = 30) {
  const token = newToken();
  const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  await pool.query(
    'INSERT INTO sessions (account_id, token, kind, expires_at) VALUES ($1, $2, $3, $4)',
    [accountId, token, kind, expires]
  );
  return token;
}

async function lookupSession(pool, token, kind) {
  if (!token) return null;
  // Select session columns explicitly (never s.*): both tables have an
  // `id` column, and `SELECT s.*, a.*` resolves the duplicate differently
  // on Postgres vs pg-mem — req.account.id must always be the ACCOUNT id.
  const r = await pool.query(
    `SELECT s.token, s.kind, s.expires_at, s.created_at, s.account_id, a.* FROM sessions s
     LEFT JOIN accounts a ON a.id = s.account_id
     WHERE s.token = $1 AND s.kind = $2 AND s.expires_at > now()`,
    [token, kind]
  );
  if (!r.rows.length) return null;
  return r.rows[0];
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

function requireMember(pool) {
  return async (req, res, next) => {
    const s = await lookupSession(pool, bearer(req), 'member');
    if (!s || !s.id) return res.status(401).json({ ok: false, error: 'login_required' });
    req.account = s;
    next();
  };
}

function requireOwner(pool) {
  return async (req, res, next) => {
    const s = await lookupSession(pool, bearer(req), 'owner');
    if (!s) {
      // A valid MEMBER session is authenticated but forbidden here
      // (403), not unauthenticated — only a missing/expired token is 401.
      const member = await lookupSession(pool, bearer(req), 'member');
      if (member) return res.status(403).json({ ok: false, error: 'owner_forbidden' });
      return res.status(401).json({ ok: false, error: 'owner_login_required' });
    }
    req.ownerSession = s;
    next();
  };
}

module.exports = {
  getOwnerPinHash,
  ownerPinConfigured,
  hashPin,
  verifyPin,
  newToken,
  newCode,
  newReferralCode,
  createSession,
  lookupSession,
  requireMember,
  requireOwner,
};
