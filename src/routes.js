// Member + public API routes for the Expense investment app.
// Rules implemented here come from the owner's spec (see README.md):
//  - XP = 1 yuan (live) + Rs. 25; only "XP" is shown, PKR value is Remaining.
//  - Registration needs a referral code; referrer gets 10 XP on verification.
//  - Withdrawal ALWAYS via Cash, minimum 30 XP, owner approval required.
//  - ATM -> Cash is free when Cash holds >= 30 XP or the account has >= 3
//    verified direct referrals; otherwise a ONE-TIME 15 XP fee unlocks it.
//  - Direct ATM withdrawal carries a $15 fee (handled in the owner panel).
//  - Transfers land in the receiver's ATM. Gold vs XP trading is real P/L.
//  - Lucky Wheel: bet min 2 XP, pick 0-9, 10x when the pin lands on it.
//  - 15 verified direct referrals ends the account life (milestone payout).
const express = require('express');
const { getPool, withTx, num } = require('./db');
const { getXpPrice, getGoldMarket, round2 } = require('./prices');
const auth = require('./auth');
const mailer = require('./mailer');

const PIN_RE = /^\d{4,8}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PIN_TRIES = 5;
const WITHDRAW_METHODS = ['jazzcash', 'easypaisa', 'sadapay', 'bank'];

// Email a verification code when the member chose the email channel.
// Never throws and never blocks the caller: if SMTP is not configured
// the owner forwards the code from the owner panel, as before.
// Returns true when the email was sent.
async function emailCodeIfEmailChannel(email, code, channel, purpose) {
  if (channel !== 'email') return false;
  try {
    const r = await mailer.sendCodeEmail(email, code, purpose);
    return r.sent === true;
  } catch (e) {
    console.error('email code send failed', e && e.message);
    return false;
  }
}

function bad(res, status, error, extra = {}) {
  return res.status(status).json({ ok: false, error, ...extra });
}

async function ledger(client, accountId, kind, amount, wallet, balanceAfter, note, refType = null, refId = null) {
  await client.query(
    `INSERT INTO token_ledger (account_id, kind, amount, wallet, balance_after, note, ref_type, ref_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [accountId, kind, amount, wallet, balanceAfter, note, refType, refId]
  );
}

function publicAccount(a) {
  return {
    id: a.id,
    name: a.name,
    email: a.email,
    phone: a.phone,
    referralCode: a.referral_code,
    referredById: a.referred_by_id,
    verified: a.verified,
    status: a.status,
    atmXp: num(a.atm_xp),
    cashXp: num(a.cash_xp),
    goldGrams: num(a.gold_grams),
    feeUnlocked: a.fee_unlocked,
    milestoneReached: a.milestone_reached,
    createdAt: a.created_at,
    verifiedAt: a.verified_at,
  };
}

async function verifiedReferrals(pool, accountId) {
  const r = await pool.query(
    'SELECT id, name, email, verified, created_at FROM accounts WHERE referred_by_id = $1 ORDER BY created_at ASC',
    [accountId]
  );
  return r.rows;
}

async function pendingWithdrawHold(pool, accountId) {
  const r = await pool.query(
    "SELECT COALESCE(SUM(amount_xp),0) AS s FROM withdrawals WHERE account_id = $1 AND status IN ('pending','awaiting_member_otp')",
    [accountId]
  );
  return num(r.rows[0].s);
}

// Withdrawals are locked for 24 hours after a PIN change. Returns
// { locked: true, unlockAt } or { locked: false }.
function pinChangeLock(account) {
  if (!account.pin_changed_at) return { locked: false };
  const unlockAt = new Date(new Date(account.pin_changed_at).getTime() + 24 * 60 * 60 * 1000);
  if (unlockAt > new Date()) return { locked: true, unlockAt: unlockAt.toISOString() };
  return { locked: false };
}

async function ipBlocked(pool, ip) {
  if (!ip) return false;
  const r = await pool.query('SELECT blocked_until FROM ip_blocks WHERE ip = $1', [ip]);
  return r.rows.length && r.rows[0].blocked_until && new Date(r.rows[0].blocked_until) > new Date();
}

// A wrong PIN on a money action: count it. At 5 tries the account (and the
// IP) is blocked until the owner unblocks it. Returns attempts left.
async function recordPinFailure(pool, account, ip) {
  const attempts = (account.failed_pin_attempts || 0) + 1;
  const blocked = attempts >= MAX_PIN_TRIES;
  await pool.query(
    `UPDATE accounts SET failed_pin_attempts = $1, last_ip = $4, status = CASE WHEN $2 THEN 'blocked' ELSE status END WHERE id = $3`,
    [attempts, blocked, account.id, ip || '']
  );
  if (ip) {
    await pool.query(
      `INSERT INTO ip_blocks (ip, attempts, blocked_until, updated_at) VALUES ($1, 1, NULL, now())
       ON CONFLICT (ip) DO UPDATE SET attempts = ip_blocks.attempts + 1, updated_at = now()`,
      [ip]
    );
    const r = await pool.query('SELECT attempts FROM ip_blocks WHERE ip = $1', [ip]);
    if (num(r.rows[0].attempts) >= MAX_PIN_TRIES) {
      await pool.query("UPDATE ip_blocks SET blocked_until = '2999-01-01' WHERE ip = $1", [ip]);
    }
  }
  return { attemptsLeft: Math.max(0, MAX_PIN_TRIES - attempts), blocked };
}

async function resetPinFailures(pool, accountId) {
  await pool.query('UPDATE accounts SET failed_pin_attempts = 0 WHERE id = $1', [accountId]);
}

// Verify the member PIN for a money action. Returns {ok} or {error, status}.
async function checkMoneyPin(pool, req, account) {
  if (account.status === 'blocked') return { error: 'account_blocked', status: 403 };
  if (account.status === 'suspended') return { error: 'account_suspended', status: 403 };
  if (account.status === 'ended') return { error: 'account_ended', status: 403 };
  if (await ipBlocked(pool, req.ip)) return { error: 'ip_blocked', status: 403 };
  const pin = String(req.body.pin || '');
  const okPin = await auth.verifyPin(pin, account.pin_hash);
  if (!okPin) {
    const f = await recordPinFailure(pool, account, req.ip);
    return { error: 'wrong_pin', status: 401, attemptsLeft: f.attemptsLeft, blocked: f.blocked };
  }
  if (num(account.failed_pin_attempts) > 0) await resetPinFailures(pool, account.id);
  return { ok: true };
}

function router() {
  const pool = getPool();
  const r = express.Router();
  const needMember = auth.requireMember(pool);

  // ---------- public prices ----------
  r.get('/token-price', async (req, res) => {
    try {
      const xp = await getXpPrice(pool);
      res.json({ ok: true, ...xp });
    } catch (e) {
      res.status(500).json({ ok: false, error: 'price_unavailable' });
    }
  });

  r.get('/gold-market', async (req, res) => {
    try {
      const m = await getGoldMarket(pool);
      res.json({ ok: true, ...m });
    } catch (e) {
      res.status(500).json({ ok: false, error: 'gold_unavailable' });
    }
  });

  // ---------- registration + verification ----------
  r.post('/register', async (req, res) => {
    const { name, email, phone, pin, referralCode, channel } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const ch = ['sms', 'whatsapp', 'email'].includes(channel) ? channel : 'sms';
    if (!name || String(name).trim().length < 2) return bad(res, 400, 'name_required');
    if (!EMAIL_RE.test(cleanEmail)) return bad(res, 400, 'email_invalid');
    if (!PIN_RE.test(String(pin || ''))) return bad(res, 400, 'pin_invalid');
    if (!referralCode || String(referralCode).trim().length < 1) return bad(res, 400, 'referral_required');
    try {
      const ref = await pool.query(
        "SELECT * FROM accounts WHERE referral_code = $1 AND verified = TRUE AND status = 'active'",
        [String(referralCode).trim().toUpperCase()]
      );
      if (!ref.rows.length) return bad(res, 400, 'referral_invalid');
      const exists = await pool.query('SELECT id FROM accounts WHERE email = $1', [cleanEmail]);
      if (exists.rows.length) return bad(res, 400, 'email_exists');
      const out = await withTx(async (c) => {
        let code;
        for (let i = 0; i < 5; i++) {
          code = auth.newReferralCode();
          const clash = await c.query('SELECT id FROM accounts WHERE referral_code = $1', [code]);
          if (!clash.rows.length) break;
        }
        const pinHash = await auth.hashPin(String(pin));
        const ins = await c.query(
          `INSERT INTO accounts (name, email, phone, pin_hash, referral_code, referred_by_id, verified)
           VALUES ($1,$2,$3,$4,$5,$6,FALSE) RETURNING id`,
          [String(name).trim(), cleanEmail, String(phone || '').trim(), pinHash, code, ref.rows[0].id]
        );
        const accountId = ins.rows[0].id;
        const vcode = auth.newCode();
        await c.query(
          `INSERT INTO verification_codes (account_id, code, channel, purpose, expires_at)
           VALUES ($1,$2,$3,'register', now() + interval '15 minutes')`,
          [accountId, vcode, ch]
        );
        return { accountId, myReferralCode: code, vcode };
      });
      // Email channel: the code is emailed to the member automatically.
      // SMS / WhatsApp: the owner forwards it from the owner panel.
      // The code itself is NEVER returned to the member in the response.
      const emailSent = await emailCodeIfEmailChannel(cleanEmail, out.vcode, ch, 'register');
      res.json({ ok: true, accountId: out.accountId, myReferralCode: out.myReferralCode, emailSent, message: 'registered_pending_verification' });
    } catch (e) {
      console.error('register error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/verify', async (req, res) => {
    const { email, code } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(cleanEmail) || !code) return bad(res, 400, 'invalid_input');
    try {
      const acc = await pool.query('SELECT * FROM accounts WHERE email = $1', [cleanEmail]);
      if (!acc.rows.length) return bad(res, 400, 'account_not_found');
      const a = acc.rows[0];
      if (a.verified) return res.json({ ok: true, already: true });
      const vc = await pool.query(
        `SELECT * FROM verification_codes WHERE account_id = $1 AND purpose = 'register'
         AND used = FALSE AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
        [a.id]
      );
      if (!vc.rows.length) return bad(res, 400, 'code_expired');
      if (vc.rows[0].code !== String(code).trim()) return bad(res, 400, 'code_wrong');
      const out = await withTx(async (c) => {
        await c.query('UPDATE verification_codes SET used = TRUE WHERE id = $1', [vc.rows[0].id]);
        await c.query("UPDATE accounts SET verified = TRUE, verified_at = now() WHERE id = $1", [a.id]);
        let bonus = null;
        if (a.referred_by_id) {
          const ref = await c.query('SELECT * FROM accounts WHERE id = $1', [a.referred_by_id]);
          if (ref.rows.length && ref.rows[0].status === 'active') {
            const refAcc = ref.rows[0];
            const newCash = round2(num(refAcc.cash_xp) + 10);
            await c.query('UPDATE accounts SET cash_xp = $1 WHERE id = $2', [newCash, refAcc.id]);
            await ledger(c, refAcc.id, 'referral_bonus', 10, 'cash', newCash, 'you got 10 referral tokens', 'account', a.id);
            bonus = { referrerId: refAcc.id, amount: 10 };
            // Milestone: 15 verified direct referrals ends the account life.
            const cnt = await c.query(
              "SELECT COUNT(*) AS n FROM accounts WHERE referred_by_id = $1 AND verified = TRUE",
              [refAcc.id]
            );
            if (num(cnt.rows[0].n) >= 15 && !refAcc.milestone_reached) {
              await c.query('UPDATE accounts SET milestone_reached = TRUE WHERE id = $1', [refAcc.id]);
              await c.query(
                `INSERT INTO milestone_payouts (account_id, status) VALUES ($1, 'pending')`,
                [refAcc.id]
              );
            }
          }
        }
        return { bonus };
      });
      res.json({ ok: true, verified: true, ...out });
    } catch (e) {
      console.error('verify error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/resend-code', async (req, res) => {
    const { email, channel } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const ch = ['sms', 'whatsapp', 'email'].includes(channel) ? channel : 'sms';
    if (!EMAIL_RE.test(cleanEmail)) return bad(res, 400, 'email_invalid');
    try {
      const acc = await pool.query('SELECT * FROM accounts WHERE email = $1', [cleanEmail]);
      if (!acc.rows.length) return bad(res, 400, 'account_not_found');
      const a = acc.rows[0];
      if (a.verified) return res.json({ ok: true, already: true });
      await pool.query(
        "UPDATE verification_codes SET used = TRUE WHERE account_id = $1 AND purpose = 'register' AND used = FALSE",
        [a.id]
      );
      const vcode = auth.newCode();
      await pool.query(
        `INSERT INTO verification_codes (account_id, code, channel, purpose, expires_at)
         VALUES ($1,$2,$3,'register', now() + interval '15 minutes')`,
        [a.id, vcode, ch]
      );
      const emailSent = await emailCodeIfEmailChannel(cleanEmail, vcode, ch, 'register');
      res.json({ ok: true, emailSent, message: 'code_resent' });
    } catch (e) {
      console.error('resend error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- login / me ----------
  r.post('/login', async (req, res) => {
    const { email, pin } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(cleanEmail) || !pin) return bad(res, 400, 'invalid_input');
    try {
      const acc = await pool.query('SELECT * FROM accounts WHERE email = $1', [cleanEmail]);
      if (!acc.rows.length) return bad(res, 401, 'login_failed');
      const a = acc.rows[0];
      if (a.status === 'blocked') return bad(res, 403, 'account_blocked');
      if (a.status === 'suspended') return bad(res, 403, 'account_suspended');
      if (await ipBlocked(pool, req.ip)) return bad(res, 403, 'ip_blocked');
      const okPin = await auth.verifyPin(String(pin), a.pin_hash);
      if (!okPin) {
        const f = await recordPinFailure(pool, a, req.ip);
        return bad(res, 401, 'login_failed', { attemptsLeft: f.attemptsLeft, blocked: f.blocked });
      }
      if (num(a.failed_pin_attempts) > 0) await resetPinFailures(pool, a.id);
      await pool.query('UPDATE accounts SET last_ip = $1 WHERE id = $2', [req.ip || '', a.id]);
      const token = await auth.createSession(pool, a.id, 'member');
      res.json({ ok: true, token, account: publicAccount(a) });
    } catch (e) {
      console.error('login error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/me', needMember, async (req, res) => {
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const refs = await verifiedReferrals(pool, a.id);
      const xp = await getXpPrice(pool);
      const verifiedCount = refs.filter((x) => x.verified).length;
      res.json({
        ok: true,
        account: publicAccount(a),
        referrals: refs.map((x) => ({ id: x.id, name: x.name, verified: x.verified, createdAt: x.created_at })),
        verifiedReferrals: verifiedCount,
        milestoneProgress: Math.min(verifiedCount, 15) + '/15',
        theme: a.status === 'active' ? 'green' : 'dull',
        xpPkr: xp.xpPkr,
        xpStale: xp.stale,
        remainingPkr: xp.xpPkr ? round2((num(a.atm_xp) + num(a.cash_xp)) * xp.xpPkr) : null,
      });
    } catch (e) {
      console.error('me error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- resolve a transfer receiver (name only) ----------
  // The sender types/pastes a referral code or email and sees the
  // receiver's NAME before sending. Only name + referral code are
  // returned — never email, phone or balances.
  r.get('/resolve-account', needMember, async (req, res) => {
    const q = String(req.query.query || '').trim();
    if (!q) return bad(res, 400, 'recipient_required');
    try {
      const recv = await pool.query(
        'SELECT name, referral_code FROM accounts WHERE referral_code = $1 OR email = $2',
        [q.toUpperCase(), q.toLowerCase()]
      );
      if (!recv.rows.length) return bad(res, 400, 'recipient_not_found');
      res.json({ ok: true, name: recv.rows[0].name, referralCode: recv.rows[0].referral_code });
    } catch (e) {
      console.error('resolve-account error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- change PIN (24h withdrawal lock after a change) ----------
  r.post('/change-pin', needMember, async (req, res) => {
    const currentPin = String(req.body.currentPin || '');
    const newPin = String(req.body.newPin || '');
    if (!PIN_RE.test(newPin)) return bad(res, 400, 'pin_invalid');
    if (currentPin === newPin) return bad(res, 400, 'pin_unchanged');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status === 'blocked') return bad(res, 403, 'account_blocked');
      if (a.status === 'suspended') return bad(res, 403, 'account_suspended');
      if (a.status === 'ended') return bad(res, 403, 'account_ended');
      if (await ipBlocked(pool, req.ip)) return bad(res, 403, 'ip_blocked');
      const okPin = await auth.verifyPin(currentPin, a.pin_hash);
      if (!okPin) {
        const f = await recordPinFailure(pool, a, req.ip);
        return bad(res, 401, 'wrong_pin', { attemptsLeft: f.attemptsLeft, blocked: f.blocked });
      }
      const pinHash = await auth.hashPin(newPin);
      await pool.query(
        'UPDATE accounts SET pin_hash = $1, pin_changed_at = now(), failed_pin_attempts = 0 WHERE id = $2',
        [pinHash, a.id]
      );
      const unlockAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      res.json({ ok: true, message: 'pin_changed', withdrawLockedUntil: unlockAt });
    } catch (e) {
      console.error('change-pin error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- saved payout accounts (withdrawal destinations) ----------
  // Saving an account requires the member PIN, checked server-side — that
  // PIN check IS the ownership confirmation ("yes, this is my account").
  r.post('/payout-accounts', needMember, async (req, res) => {
    const method = String(req.body.method || '').toLowerCase();
    const number = String(req.body.number || '').trim();
    if (!WITHDRAW_METHODS.includes(method)) return bad(res, 400, 'method_invalid');
    if (number.length < 10 || number.length > 20) return bad(res, 400, 'account_number_invalid');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      const ins = await pool.query(
        `INSERT INTO payout_accounts (account_id, method, number, verified)
         VALUES ($1,$2,$3,TRUE) RETURNING id, method, number, verified, created_at`,
        [a.id, method, number]
      );
      res.json({ ok: true, payoutAccount: ins.rows[0] });
    } catch (e) {
      console.error('payout-account save error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/payout-accounts', needMember, async (req, res) => {
    try {
      const rows = await pool.query(
        'SELECT id, method, number, verified, created_at FROM payout_accounts WHERE account_id = $1 ORDER BY created_at ASC',
        [req.account.id]
      );
      res.json({ ok: true, payoutAccounts: rows.rows });
    } catch (e) {
      console.error('payout-account list error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.delete('/payout-accounts/:id', needMember, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id) return bad(res, 400, 'payout_account_required');
    try {
      const del = await pool.query(
        'DELETE FROM payout_accounts WHERE id = $1 AND account_id = $2',
        [id, req.account.id]
      );
      if (!del.rowCount) return bad(res, 404, 'payout_account_not_found');
      res.json({ ok: true, deleted: true });
    } catch (e) {
      console.error('payout-account delete error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- wallets ----------
  r.post('/move-to-cash', needMember, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    if (!amount || amount < 30) return bad(res, 400, 'min_30_xp');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      if (num(a.atm_xp) < amount) return bad(res, 400, 'insufficient_atm');
      const refs = await verifiedReferrals(pool, a.id);
      const verifiedCount = refs.filter((x) => x.verified).length;
      const free = num(a.cash_xp) >= 30 || verifiedCount >= 3;
      const out = await withTx(async (c) => {
        let feeCharged = 0;
        let feeUnlocked = a.fee_unlocked;
        if (!free && !feeUnlocked) {
          if (num(a.atm_xp) < amount + 15) throw Object.assign(new Error('insufficient_for_fee'), { code: 'insufficient_for_fee' });
          // One-time 15 XP fee goes to the root (owner) account's ATM.
          const root = await c.query('SELECT id, atm_xp FROM accounts WHERE referred_by_id IS NULL ORDER BY id ASC LIMIT 1');
          if (root.rows.length) {
            const rootNew = round2(num(root.rows[0].atm_xp) + 15);
            await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootNew, root.rows[0].id]);
            await ledger(c, root.rows[0].id, 'move_fee', 15, 'atm', rootNew, 'ATM to Cash one-time fee', 'account', a.id);
          }
          feeCharged = 15;
          feeUnlocked = true;
        }
        const atmAfter = round2(num(a.atm_xp) - amount - feeCharged);
        const cashAfter = round2(num(a.cash_xp) + amount);
        await c.query('UPDATE accounts SET atm_xp = $1, cash_xp = $2, fee_unlocked = $3 WHERE id = $4', [atmAfter, cashAfter, feeUnlocked, a.id]);
        await ledger(c, a.id, 'move_to_cash', amount, 'cash', cashAfter, feeCharged ? 'ATM to Cash (15 XP one-time fee paid, unlocked)' : 'ATM to Cash', 'account', a.id);
        if (feeCharged) await ledger(c, a.id, 'move_fee', -15, 'atm', atmAfter, 'One-time ATM to Cash fee', 'account', a.id);
        return { feeCharged, atmAfter, cashAfter, feeUnlocked };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code === 'insufficient_for_fee') return bad(res, 400, 'insufficient_for_fee');
      console.error('move-to-cash error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/send-tokens', needMember, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    const to = String(req.body.to || '').trim();
    if (!amount || amount < 1) return bad(res, 400, 'min_1_xp');
    if (!to) return bad(res, 400, 'recipient_required');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      const recv = await pool.query(
        'SELECT * FROM accounts WHERE referral_code = $1 OR email = $2',
        [to.toUpperCase(), to.toLowerCase()]
      );
      if (!recv.rows.length) return bad(res, 400, 'recipient_not_found');
      const b = recv.rows[0];
      if (b.id === a.id) return bad(res, 400, 'cannot_send_self');
      if (!b.verified || b.status !== 'active') return bad(res, 400, 'recipient_not_active');
      if (num(a.atm_xp) < amount) return bad(res, 400, 'insufficient_atm');
      const out = await withTx(async (c) => {
        const atmAfter = round2(num(a.atm_xp) - amount);
        const recvAfter = round2(num(b.atm_xp) + amount);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [atmAfter, a.id]);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [recvAfter, b.id]);
        await ledger(c, a.id, 'transfer_out', -amount, 'atm', atmAfter, 'Sent to ' + b.name, 'account', b.id);
        await ledger(c, b.id, 'transfer_in', amount, 'atm', recvAfter, 'Received from ' + a.name, 'account', a.id);
        const t = await c.query(
          'INSERT INTO transfers (from_account_id, to_account_id, amount) VALUES ($1,$2,$3) RETURNING id',
          [a.id, b.id, amount]
        );
        return { transferId: t.rows[0].id, atmAfter, receiver: b.name };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      console.error('send-tokens error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- token purchase (receipt -> owner approves -> XP issued) ----------
  r.post('/token-purchase', needMember, async (req, res) => {
    const amountXp = Math.floor(num(req.body.amountXp));
    const amountPkr = round2(num(req.body.amountPkr));
    const method = ['jazzcash', 'easypaisa', 'bank'].includes(req.body.method) ? req.body.method : 'jazzcash';
    const receiptRef = String(req.body.receiptRef || '').trim().slice(0, 120);
    if (!amountXp || amountXp < 10) return bad(res, 400, 'min_10_xp');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      const ins = await pool.query(
        `INSERT INTO token_purchases (account_id, amount_xp, amount_pkr, method, receipt_ref, status)
         VALUES ($1,$2,$3,$4,$5,'pending') RETURNING id`,
        [a.id, amountXp, amountPkr, method, receiptRef]
      );
      res.json({ ok: true, purchaseId: ins.rows[0].id, status: 'pending' });
    } catch (e) {
      console.error('purchase error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/purchases', needMember, async (req, res) => {
    const rows = await pool.query(
      'SELECT * FROM token_purchases WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.account.id]
    );
    res.json({ ok: true, purchases: rows.rows });
  });

  // ---------- gold trading ----------
  r.post('/buy-gold', needMember, async (req, res) => {
    const grams = num(req.body.grams);
    if (!grams || grams < 0.1) return bad(res, 400, 'min_01_gram');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      const m = await getGoldMarket(pool);
      if (!m.xpPerGram) return bad(res, 503, 'price_unavailable');
      const cost = round2(grams * m.xpPerGram);
      const total = round2(num(a.atm_xp) + num(a.cash_xp));
      if (total < cost) return bad(res, 400, 'insufficient_xp');
      const out = await withTx(async (c) => {
        const fromAtm = Math.min(num(a.atm_xp), cost);
        const fromCash = round2(cost - fromAtm);
        const atmAfter = round2(num(a.atm_xp) - fromAtm);
        const cashAfter = round2(num(a.cash_xp) - fromCash);
        const goldAfter = round2(num(a.gold_grams) + grams);
        await c.query('UPDATE accounts SET atm_xp = $1, cash_xp = $2, gold_grams = $3 WHERE id = $4', [atmAfter, cashAfter, goldAfter, a.id]);
        await ledger(c, a.id, 'trade_buy', -cost, 'atm', atmAfter, 'Bought ' + grams + ' g gold @ ' + m.xpPerGram + ' XP/g', 'trade', null);
        await c.query(
          'INSERT INTO trades (account_id, side, grams, price_per_gram_xp, total_xp) VALUES ($1,\'buy\',$2,$3,$4)',
          [a.id, grams, m.xpPerGram, cost]
        );
        return { cost, xpPerGram: m.xpPerGram, atmAfter, cashAfter, goldAfter };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      console.error('buy-gold error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/sell-gold', needMember, async (req, res) => {
    const grams = num(req.body.grams);
    if (!grams || grams < 0.1) return bad(res, 400, 'min_01_gram');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      if (num(a.gold_grams) < grams) return bad(res, 400, 'insufficient_gold');
      const m = await getGoldMarket(pool);
      if (!m.xpPerGram) return bad(res, 503, 'price_unavailable');
      const proceeds = round2(grams * m.xpPerGram);
      const out = await withTx(async (c) => {
        const atmAfter = round2(num(a.atm_xp) + proceeds);
        const goldAfter = round2(num(a.gold_grams) - grams);
        await c.query('UPDATE accounts SET atm_xp = $1, gold_grams = $2 WHERE id = $3', [atmAfter, goldAfter, a.id]);
        await ledger(c, a.id, 'trade_sell', proceeds, 'atm', atmAfter, 'Sold ' + grams + ' g gold @ ' + m.xpPerGram + ' XP/g', 'trade', null);
        await c.query(
          'INSERT INTO trades (account_id, side, grams, price_per_gram_xp, total_xp) VALUES ($1,\'sell\',$2,$3,$4)',
          [a.id, grams, m.xpPerGram, proceeds]
        );
        return { proceeds, xpPerGram: m.xpPerGram, atmAfter, goldAfter };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      console.error('sell-gold error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- lucky wheel ----------
  r.post('/wheel', needMember, async (req, res) => {
    const pick = parseInt(req.body.pick, 10);
    const bet = Math.floor(num(req.body.bet));
    if (Number.isNaN(pick) || pick < 0 || pick > 9) return bad(res, 400, 'pick_0_9');
    if (!bet || bet < 2) return bad(res, 400, 'min_bet_2');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      const total = round2(num(a.atm_xp) + num(a.cash_xp));
      if (total < bet) return bad(res, 400, 'insufficient_xp');
      const result = require('crypto').randomInt(0, 10);
      const won = result === pick;
      const payout = won ? bet * 10 : 0;
      const out = await withTx(async (c) => {
        const fromAtm = Math.min(num(a.atm_xp), bet);
        const fromCash = round2(bet - fromAtm);
        let atmAfter = round2(num(a.atm_xp) - fromAtm);
        const cashAfter = round2(num(a.cash_xp) - fromCash);
        if (won) atmAfter = round2(atmAfter + payout);
        await c.query('UPDATE accounts SET atm_xp = $1, cash_xp = $2 WHERE id = $3', [atmAfter, cashAfter, a.id]);
        await ledger(c, a.id, 'wheel_bet', -bet, 'atm', atmAfter, 'Wheel bet on ' + pick, 'wheel', null);
        if (won) await ledger(c, a.id, 'wheel_win', payout, 'atm', atmAfter, 'Wheel 10x win on ' + pick, 'wheel', null);
        const s = await c.query(
          'INSERT INTO wheel_spins (account_id, pick, result, bet_xp, payout_xp, won) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
          [a.id, pick, result, bet, payout, won]
        );
        return { spinId: s.rows[0].id, atmAfter, cashAfter };
      });
      res.json({ ok: true, pick, result, won, payout, ...out });
    } catch (e) {
      console.error('wheel error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- withdrawals (Cash only, min 30 XP, two-step: PIN, then
  // member OTP by email, then the request enters owner approval) ----------
  r.post('/withdraw', needMember, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    if (!amount || amount < 30) return bad(res, 400, 'min_30_xp');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      // 24h lock after a PIN change: no withdrawal at all.
      const lock = pinChangeLock(a);
      if (lock.locked) return bad(res, 403, 'withdraw_locked', { unlockAt: lock.unlockAt });
      // Resolve method + number: a saved payout account wins; otherwise the
      // caller supplies method + account number directly (old clients).
      let method = String(req.body.method || '').toLowerCase();
      let accountNumber = String(req.body.accountNumber || '').trim();
      const payoutAccountId = parseInt(req.body.payoutAccountId, 10);
      if (payoutAccountId) {
        const pa = await pool.query(
          'SELECT * FROM payout_accounts WHERE id = $1 AND account_id = $2',
          [payoutAccountId, a.id]
        );
        if (!pa.rows.length) return bad(res, 400, 'payout_account_not_found');
        method = pa.rows[0].method;
        accountNumber = pa.rows[0].number;
      }
      if (!WITHDRAW_METHODS.includes(method)) method = 'jazzcash';
      if (accountNumber.length < 10 || accountNumber.length > 20) return bad(res, 400, 'account_number_invalid');
      const hold = await pendingWithdrawHold(pool, a.id);
      if (num(a.cash_xp) < amount + hold) return bad(res, 400, 'insufficient_cash');
      const xp = await getXpPrice(pool);
      const amountPkr = xp.xpPkr ? round2(amount * xp.xpPkr) : 0;
      const otp = auth.newCode();
      const ins = await pool.query(
        `INSERT INTO withdrawals (account_id, method, account_number, amount_xp, amount_pkr, status, otp_code, otp_expires_at)
         VALUES ($1,$2,$3,$4,$5,'awaiting_member_otp',$6, now() + interval '24 hours') RETURNING id`,
        [a.id, method, accountNumber, amount, amountPkr, otp]
      );
      // Member OTP (email): the member enters it to place the request.
      // Any previous unused withdrawal OTP for this account is superseded.
      await pool.query(
        "UPDATE verification_codes SET used = TRUE WHERE account_id = $1 AND purpose = 'withdrawal' AND used = FALSE",
        [a.id]
      );
      const memberCode = auth.newCode();
      await pool.query(
        `INSERT INTO verification_codes (account_id, code, channel, purpose, expires_at)
         VALUES ($1,$2,'email','withdrawal', now() + interval '15 minutes')`,
        [a.id, memberCode]
      );
      const emailSent = await emailCodeIfEmailChannel(a.email, memberCode, 'email', 'withdrawal');
      res.json({ ok: true, withdrawalId: ins.rows[0].id, status: 'awaiting_member_otp', emailSent, message: 'withdrawal_otp_sent' });
    } catch (e) {
      console.error('withdraw error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Confirm a withdrawal with the member OTP emailed to the account.
  // Only then does the request become 'pending' for owner approval.
  r.post('/withdraw/confirm', needMember, async (req, res) => {
    const code = String(req.body.code || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!code) return bad(res, 400, 'invalid_input');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (email && email !== a.email) return bad(res, 400, 'invalid_input');
      const lock = pinChangeLock(a);
      if (lock.locked) return bad(res, 403, 'withdraw_locked', { unlockAt: lock.unlockAt });
      const wd = await pool.query(
        "SELECT * FROM withdrawals WHERE account_id = $1 AND status = 'awaiting_member_otp' ORDER BY requested_at DESC LIMIT 1",
        [a.id]
      );
      if (!wd.rows.length) return bad(res, 400, 'no_pending_withdrawal');
      const vc = await pool.query(
        `SELECT * FROM verification_codes WHERE account_id = $1 AND purpose = 'withdrawal'
         AND used = FALSE AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
        [a.id]
      );
      if (!vc.rows.length) return bad(res, 400, 'code_expired');
      if (vc.rows[0].code !== code) return bad(res, 400, 'code_wrong');
      await withTx(async (c) => {
        await c.query('UPDATE verification_codes SET used = TRUE WHERE id = $1', [vc.rows[0].id]);
        await c.query("UPDATE withdrawals SET status = 'pending' WHERE id = $1", [wd.rows[0].id]);
      });
      res.json({ ok: true, withdrawalId: wd.rows[0].id, status: 'pending', message: 'withdrawal_pending_owner_approval' });
    } catch (e) {
      console.error('withdraw-confirm error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/withdrawals', needMember, async (req, res) => {
    const rows = await pool.query(
      `SELECT id, method, account_number, amount_xp, amount_pkr, status, requested_at, decided_at
       FROM withdrawals WHERE account_id = $1 ORDER BY requested_at DESC LIMIT 50`,
      [req.account.id]
    );
    res.json({ ok: true, withdrawals: rows.rows });
  });

  r.get('/ledger', needMember, async (req, res) => {
    const rows = await pool.query(
      'SELECT kind, amount, wallet, balance_after, note, created_at FROM token_ledger WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.account.id]
    );
    res.json({ ok: true, ledger: rows.rows });
  });

  return r;
}

module.exports = router;
