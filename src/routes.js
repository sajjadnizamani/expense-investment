// Member + public API routes for the Expense investment app.
// Rules implemented here come from the owner's spec (see README.md):
//  - 1 XP = 5 Saudi Riyal (live rate, SAR base — see src/prices.js).
//    Only "XP" is shown as a unit; the price is displayed in EUR + USDT
//    + BTC, never PKR, and the formula name never appears on the site.
//    The wallet Remaining is shown in USDT (the withdrawal currency).
//  - Registration needs a referral code; referrer gets 10 XP on verification.
//  - Withdrawal ALWAYS via Cash, minimum 30 XP, owner approval required.
//  - ATM -> Cash is free when Cash holds >= 30 XP or the account has >= 3
//    verified direct referrals; otherwise a ONE-TIME 15 XP fee unlocks it.
//  - Direct ATM withdrawal carries a 15 XP fee (handled in the owner panel).
//  - Transfers land in the receiver's ATM. XP trading: LONG / SHORT
//    with leverage, TP / SL, isolated or cross margin.
//  - Lucky Wheel: bet min 2 XP, pick 0-9, 10x when the pin lands on it.
//  - 15 verified direct referrals ends the account life (milestone payout).
const express = require('express');
const { getPool, withTx, num, statusTagFor, getRootAccount } = require('./db');
const { getXpPrice, getUsdPkr, getXpCandles, getXp24hStats, getP2pRate, getBtcUsd, getGoldUsd, getMarketCandles, getGoldLine, xpBtcValue, round2 } = require('./prices');
const auth = require('./auth');
const mailer = require('./mailer');

const PIN_RE = /^\d{4,8}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PIN_TRIES = 5;
// Withdrawals pay out ONLY to the member's Binance USDT deposit address
// on BEP20 — no JazzCash / Easypaisa / SadaPay / bank any more (changed
// 2026-12-06). Buy XP purchases accept JazzCash / Easypaisa / bank, plus
// USDT (BEP20) sent to the owner's single saved Bitget deposit address.
const WITHDRAW_METHODS = ['wallet'];

// A BscScan transaction hash: 0x + 64 hex characters. This is the receipt
// for a USDT purchase — the owner verifies it on BscScan before approving.
const TXN_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

// A Binance BEP20 deposit address: 0x + 40 hex characters. Same strict
// format as the owner wallet addresses — a TRC20 (T…) address cannot
// receive USDT on BEP20, so anything else is rejected rather than
// risking lost funds.
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

// Email a verification code when the member chose the email channel.
// Never throws and never blocks the caller: if SMTP is not configured
// the owner forwards the code from the owner panel, as before.
// phrase is the member's anti-phishing code (null = not set) — it is
// printed in the email so the member can tell a real email from a fake.
// Returns true when the email was sent.
async function emailCodeIfEmailChannel(email, code, channel, purpose, phrase) {
  if (channel !== 'email') return false;
  try {
    const r = await mailer.sendCodeEmail(email, code, purpose, phrase || null);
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
    gameXp: num(a.game_xp),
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

async function pendingWithdrawHold(pool, accountId, source) {
  // Holds are per source: a pending Game withdrawal never blocks a
  // Cash withdrawal (and vice versa) — each source only holds its own.
  const r = await pool.query(
    source
      ? "SELECT COALESCE(SUM(amount_xp),0) AS s FROM withdrawals WHERE account_id = $1 AND status IN ('pending','awaiting_member_otp') AND source = $2"
      : "SELECT COALESCE(SUM(amount_xp),0) AS s FROM withdrawals WHERE account_id = $1 AND status IN ('pending','awaiting_member_otp')",
    source ? [accountId, source] : [accountId]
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
      const usdPkr = await getUsdPkr(pool);
      const stats = await getXp24hStats(pool);
      const btc = await getBtcUsd(pool);
      const gold = await getGoldUsd(pool);
      // XP in BTC: the USD value divided by the live BTC price.
      // Null when the BTC price is unknown — the frontend shows "—".
      const xpBtc = xpBtcValue(xp.xpUsdt, btc.btcUsd);
      res.json({ ok: true, ...xp, usdPkr, xpBtc, btcUsd: btc.btcUsd, goldUsd: gold.goldUsd, ...stats });
    } catch (e) {
      res.status(500).json({ ok: false, error: 'price_unavailable' });
    }
  });

  // ---------- public live BTC / Gold market candles (landing scene) ----------
  // Real Binance klines only, 15m, last 100. symbol = BTCUSDT | PAXGUSDT.
  // If PAXG klines are unavailable and no cached candles exist, gold
  // falls back to a live line from sampled gold-api.com prices.
  r.get('/market-candles', async (req, res) => {
    try {
      const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
      if (symbol !== 'BTCUSDT' && symbol !== 'PAXGUSDT') {
        return res.status(400).json({ ok: false, error: 'symbol_invalid' });
      }
      const out = await getMarketCandles(pool, symbol);
      if (out.candles.length) return res.json(out);
      if (symbol === 'PAXGUSDT') {
        const line = await getGoldLine(pool);
        return res.json(line);
      }
      return res.json(out);
    } catch (e) {
      console.error('market-candles error', e.message);
      res.status(500).json({ ok: false, error: 'price_unavailable' });
    }
  });

  // ---------- public Binance P2P USDT/PKR rate ----------
  // Best BUY rate, cached 5 minutes server-side. Never crashes the site:
  // on any failure it returns the last cached rate flagged stale, or
  // rate null. The owner uses this rate when he converts member PKR to
  // USDT on P2P himself; members see it as the USDT value of a Buy XP
  // payment (informational only — the purchase flow is unchanged).
  r.get('/p2p-rate', async (req, res) => {
    try {
      const rate = await getP2pRate(pool);
      res.json({ ok: true, ...rate });
    } catch (e) {
      console.error('p2p-rate error', e.message);
      res.json({ ok: true, rate: null, stale: true, updatedAt: null });
    }
  });

  // ---------- public USDT deposit address (owner's single Bitget address) ----------
  // A deposit (receiving) address is meant to be shared publicly: buyers
  // send USDT (BEP20) to this one address. Only the Bitget address +
  // network are returned — never anything else owner-related. Nulls when
  // the owner has not saved an address yet; never an error, never a crash.
  r.get('/usdt-address', async (req, res) => {
    try {
      const rows = await pool.query(
        "SELECT key, value FROM owner_settings WHERE key IN ('bitget_address','bitget_network')"
      );
      let address = null;
      let network = null;
      for (const row of rows.rows) {
        if (row.key === 'bitget_address') address = row.value;
        if (row.key === 'bitget_network') network = row.value;
      }
      res.json({ ok: true, address, network });
    } catch (e) {
      console.error('usdt-address error', e.message);
      res.json({ ok: true, address: null, network: null });
    }
  });

  // ---------- public leaderboard (top 10 each) ----------
  // Names are already shown in-app in referrals lists, so showing them
  // here is consistent. Only the name and the number are returned.
  r.get('/leaderboard', async (req, res) => {
    try {
      const ref = await pool.query(
        `SELECT a.name, COUNT(*) AS count FROM accounts a
         JOIN accounts r ON r.referred_by_id = a.id
         WHERE r.verified = TRUE GROUP BY a.id, a.name
         ORDER BY count DESC, a.name ASC LIMIT 10`
      );
      const tr = await pool.query(
        `SELECT a.name, COALESCE(SUM(p.margin_xp),0) AS volume FROM accounts a
         JOIN positions p ON p.account_id = a.id
         WHERE p.status = 'closed' GROUP BY a.id, a.name
         ORDER BY volume DESC, a.name ASC LIMIT 10`
      );
      res.json({
        ok: true,
        referrers: ref.rows.map((x, i) => ({ rank: i + 1, name: x.name, count: Number(x.count) })),
        traders: tr.rows.map((x, i) => ({ rank: i + 1, name: x.name, volumeXp: num(x.volume) })),
      });
    } catch (e) {
      console.error('leaderboard error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/xp-candles', async (req, res) => {
    try {
      const xp = await getXpPrice(pool);
      const c = await getXpCandles(pool, req.query.timeframe);
      res.json({ ok: true, ...c, currentPricePkr: xp.xpPkr, usdPkr: await getUsdPkr(pool), stale: xp.stale });
    } catch (e) {
      res.status(500).json({ ok: false, error: 'price_unavailable' });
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
      const exists = await pool.query('SELECT id FROM accounts WHERE LOWER(email) = $1', [cleanEmail]);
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
      // A brand-new account has no anti-phishing phrase yet (null).
      const emailSent = await emailCodeIfEmailChannel(cleanEmail, out.vcode, ch, 'register', null);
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
      const acc = await pool.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [cleanEmail]);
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
            // House-funded (fixed supply 10,000 — no minting): the 10 XP
            // comes out of the root/house account's ATM. If the house
            // cannot cover it, the bonus is skipped and logged — the
            // member is still verified, only the bonus is not paid.
            const root = await getRootAccount(c);
            if (root.rows.length && num(root.rows[0].atm_xp) >= 10) {
              const rootAfter = round2(num(root.rows[0].atm_xp) - 10);
              await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
              const newCash = round2(num(refAcc.cash_xp) + 10);
              await c.query('UPDATE accounts SET cash_xp = $1 WHERE id = $2', [newCash, refAcc.id]);
              await ledger(c, refAcc.id, 'referral_bonus', 10, 'cash', newCash, 'you got 10 referral tokens', 'account', a.id);
              bonus = { referrerId: refAcc.id, amount: 10 };
            } else {
              console.warn('referral bonus skipped: house cannot cover 10 XP (referrer ' + refAcc.id + ')');
            }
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
      const acc = await pool.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [cleanEmail]);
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
      const emailSent = await emailCodeIfEmailChannel(cleanEmail, vcode, ch, 'register', a.anti_phishing_code);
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
      const acc = await pool.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [cleanEmail]);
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

  // Logout: delete the member session row so the token stops working.
  // The client still clears its local token even if this call fails.
  r.post('/logout', needMember, async (req, res) => {
    try {
      await pool.query('DELETE FROM sessions WHERE token = $1', [req.account.token]);
      res.json({ ok: true });
    } catch (e) {
      console.error('logout error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/me', needMember, async (req, res) => {
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const refs = await verifiedReferrals(pool, a.id);
      const xp = await getXpPrice(pool);
      const verifiedCount = refs.filter((x) => x.verified).length;
      // Own status tag (blue withdraw > green active > colourless verified).
      const pend = await pool.query(
        `SELECT 1 FROM withdrawals WHERE account_id = $1
         AND status IN ('pending','awaiting_member_otp') LIMIT 1`,
        [a.id]
      );
      res.json({
        ok: true,
        account: publicAccount(a),
        statusTag: statusTagFor(a, pend.rows.length > 0),
        antiPhishingCode: a.anti_phishing_code || null,
        referrals: refs.map((x) => ({ id: x.id, name: x.name, verified: x.verified, createdAt: x.created_at })),
        verifiedReferrals: verifiedCount,
        milestoneProgress: Math.min(verifiedCount, 15) + '/15',
        theme: a.status === 'active' ? 'green' : 'dull',
        xpPkr: xp.xpPkr,
        xpStale: xp.stale,
        remainingPkr: xp.xpPkr ? round2((num(a.atm_xp) + num(a.cash_xp) + num(a.game_xp)) * xp.xpPkr) : null,
        // Wallet value in USDT (the withdrawal currency) — the site
        // displays this, never the PKR value. Game balance counts: it
        // is the member's own XP, only allocated for play.
        remainingUsdt: xp.xpUsdt ? round2((num(a.atm_xp) + num(a.cash_xp) + num(a.game_xp)) * xp.xpUsdt) : null,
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
        'SELECT name, referral_code FROM accounts WHERE referral_code = $1 OR LOWER(email) = $2',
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

  // ---------- anti-phishing code ----------
  // The member sets a short phrase (PIN-verified). Every OTP email the
  // site sends prints this phrase, so the member can tell a real email
  // from a fake one. An empty phrase clears it. The phrase is a display
  // phrase, not a credential — it is stored in plain text by design.
  r.post('/anti-phishing', needMember, async (req, res) => {
    const phrase = String(req.body.phrase || '').trim();
    if (phrase !== '' && (phrase.length < 3 || phrase.length > 40)) return bad(res, 400, 'phrase_invalid');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      await pool.query(
        'UPDATE accounts SET anti_phishing_code = $1 WHERE id = $2',
        [phrase === '' ? null : phrase, a.id]
      );
      res.json({ ok: true, phrase: phrase === '' ? null : phrase });
    } catch (e) {
      console.error('anti-phishing error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- saved wallet addresses (withdrawal destinations) ----------
  // Saving an address requires the member PIN, checked server-side — that
  // PIN check IS the ownership confirmation ("yes, this is my address").
  r.post('/payout-accounts', needMember, async (req, res) => {
    const method = String(req.body.method || '').toLowerCase();
    const number = String(req.body.number || '').trim();
    if (!WITHDRAW_METHODS.includes(method)) return bad(res, 400, 'method_invalid');
    if (!EVM_ADDR_RE.test(number)) return bad(res, 400, 'wallet_address_invalid');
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
          const root = await getRootAccount(c);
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

  // ---------- Game balance: ATM <-> Game (2026-12-06) ----------
  // Games (Lucky Wheel, Code Breaker) and trades draw their stake /
  // margin from the Game balance ONLY — never directly from ATM. The
  // member moves XP here first (minimum 10 XP per transfer, no
  // maximum); winnings and trade proceeds return here. Moving back to
  // ATM has no minimum. Both directions are PIN-verified money moves
  // (same check as ATM -> Cash). Fixed supply: a transfer only moves
  // XP between the member's own wallets — the total never changes.
  // Ledger kinds game_transfer_in / game_transfer_out are neutral.
  r.post('/move-to-game', needMember, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    if (!amount || amount < 10) return bad(res, 400, 'min_10_xp');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      if (num(a.atm_xp) < amount) return bad(res, 400, 'insufficient_atm');
      const out = await withTx(async (c) => {
        const atmAfter = round2(num(a.atm_xp) - amount);
        const gameAfter = round2(num(a.game_xp) + amount);
        await c.query('UPDATE accounts SET atm_xp = $1, game_xp = $2 WHERE id = $3', [atmAfter, gameAfter, a.id]);
        await ledger(c, a.id, 'game_transfer_out', -amount, 'atm', atmAfter, 'Moved ' + amount + ' XP from ATM to Game balance', 'account', a.id);
        await ledger(c, a.id, 'game_transfer_in', amount, 'game', gameAfter, 'Moved ' + amount + ' XP from ATM to Game balance', 'account', a.id);
        return { atmAfter, gameAfter };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      console.error('move-to-game error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/move-from-game', needMember, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    if (!amount || amount < 1) return bad(res, 400, 'min_1_xp');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      if (num(a.game_xp) < amount) return bad(res, 400, 'insufficient_game_balance');
      const out = await withTx(async (c) => {
        const gameAfter = round2(num(a.game_xp) - amount);
        const atmAfter = round2(num(a.atm_xp) + amount);
        await c.query('UPDATE accounts SET game_xp = $1, atm_xp = $2 WHERE id = $3', [gameAfter, atmAfter, a.id]);
        await ledger(c, a.id, 'game_transfer_out', -amount, 'game', gameAfter, 'Moved ' + amount + ' XP from Game balance to ATM', 'account', a.id);
        await ledger(c, a.id, 'game_transfer_in', amount, 'atm', atmAfter, 'Moved ' + amount + ' XP from Game balance to ATM', 'account', a.id);
        return { atmAfter, gameAfter };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      console.error('move-from-game error', e.message);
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
        'SELECT * FROM accounts WHERE referral_code = $1 OR LOWER(email) = $2',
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
    const method = ['jazzcash', 'easypaisa', 'bank', 'usdt', 'pkr-usdt'].includes(req.body.method) ? req.body.method : 'jazzcash';
    const receiptRef = String(req.body.receiptRef || '').trim().slice(0, 120);
    if (!amountXp || amountXp < 10) return bad(res, 400, 'min_10_xp');
    // USDT (BEP20) and PKR -> USDT (self-convert) purchases: the receipt
    // is the BscScan transaction hash of the USDT sent to the owner's
    // single saved Bitget address. In the self-convert flow the buyer
    // first buys USDT with PKR on Binance/Bitget P2P himself (his own
    // account, his own PKR payment — the owner's PKR account and name
    // are never involved), then sends the USDT to the same address.
    // The owner verifies the hash on BscScan before approving — XP is
    // issued only after approval, exactly like the PKR methods.
    if ((method === 'usdt' || method === 'pkr-usdt') && !TXN_HASH_RE.test(receiptRef)) return bad(res, 400, 'txn_hash_invalid');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      let amountPkr = round2(num(req.body.amountPkr));
      let amountUsdt = null;
      if (method === 'usdt' || method === 'pkr-usdt') {
        const w = await pool.query(
          "SELECT value FROM owner_settings WHERE key = 'bitget_address'"
        );
        if (!w.rows.length || !w.rows[0].value) return bad(res, 400, 'usdt_address_not_set');
        // No PKR changes hands on a USDT purchase, so amount_pkr stays 0
        // (the PKR -> USDT tracker counts real PKR only). The expected
        // USDT is stored so the owner can compare it with the real
        // transfer on BscScan at approval.
        amountPkr = 0;
        try {
          const xp = await getXpPrice(pool);
          const p2p = await getP2pRate(pool);
          if (xp.xpPkr && p2p.rate) amountUsdt = round2((amountXp * xp.xpPkr) / p2p.rate);
        } catch (e) {
          console.error('usdt expected amount error', e.message);
        }
      }
      const ins = await pool.query(
        `INSERT INTO token_purchases (account_id, amount_xp, amount_pkr, method, receipt_ref, status, amount_usdt)
         VALUES ($1,$2,$3,$4,$5,'pending',$6) RETURNING id`,
        [a.id, amountXp, amountPkr, method, receiptRef, amountUsdt]
      );
      res.json({ ok: true, purchaseId: ins.rows[0].id, status: 'pending', usdtAmount: amountUsdt });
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

  // ---------- trading terminal (LONG / SHORT, leveraged; markets XP + BTC + Gold) ----------
  // Three markets trade side by side. XP positions price XP in PKR
  // internally; BTC positions price live BTC/USDT from Binance and Gold
  // positions price live PAXG/USDT (1 oz) from Binance. In all markets
  // the margin is staked in XP from ATM: for BTC/Gold the margin is
  // converted to USDT at the live XP price when opened, P/L is computed
  // in USDT and credited back to ATM in XP at the live XP price on close.
  // Positions are perpetual-style (no expiry): the member closes manually,
  // or TP / SL / liquidation closes them.
  // TP / SL / liquidation are evaluated WITHOUT a background worker: every
  // GET /api/positions (and every close) re-evaluates all open positions
  // against the current live prices. The frontend polls positions every
  // 30s while the trading tab is open, so closes happen within ~30s while
  // the site is in use — not by a 24/7 engine (see README.md). No real BTC
  // or Gold is bought or sold on an exchange — this is the site's own terminal,
  // the same CFD-style model as XP trading.
  const POSITION_LEVERAGES = [1, 5, 10, 20, 50];

  // P/L for one open XP position at the given current price (PKR per XP).
  // notionalPkr = margin_XP x entryPrice x leverage.
  // LONG gains on a rise, SHORT gains on a fall.
  function positionPnl(pos, currentPrice) {
    const marginXp = num(pos.margin_xp);
    const entry = num(pos.entry_price_pkr);
    const notionalPkr = marginXp * entry * pos.leverage;
    const move = (currentPrice - entry) / entry;
    const signedMove = pos.direction === 'long' ? move : -move;
    const pnlPkr = round2(signedMove * notionalPkr);
    const pnlXp = round2(pnlPkr / currentPrice);
    const marginPkr = marginXp * entry;
    return { pnlPkr, pnlXp, pnlPct: marginPkr ? round2((pnlPkr / marginPkr) * 100) : 0, notionalPkr: round2(notionalPkr), marginPkr: round2(marginPkr) };
  }

  // P/L for one open USDT-market position (BTC or Gold) at the given
  // live price (USDT) and live XP price (USDT per XP). The margin was
  // converted to USDT at open (margin_usdt); notional = margin USDT x
  // leverage. P/L is computed in USDT and converted back to XP at the
  // live XP price.
  function positionPnlBtc(pos, currentBtc, xpUsdt) {
    const marginUsdt = num(pos.margin_usdt);
    const entry = num(pos.entry_price_usdt);
    const notionalUsdt = marginUsdt * pos.leverage;
    const move = (currentBtc - entry) / entry;
    const signedMove = pos.direction === 'long' ? move : -move;
    const pnlUsdt = round2(signedMove * notionalUsdt);
    const pnlXp = xpUsdt ? round2(pnlUsdt / xpUsdt) : null;
    return { pnlUsdt, pnlXp, pnlPct: marginUsdt ? round2((pnlUsdt / marginUsdt) * 100) : 0, notionalUsdt: round2(notionalUsdt), marginUsdt: round2(marginUsdt) };
  }

  // Liquidation price (XP market): the price at which the loss equals the
  // backing. Isolated: backing = staked margin only. Cross: backing =
  // staked margin + available Game balance (valued at the current price).
  function liquidationPrice(pos, atmXp, currentPrice) {
    const entry = num(pos.entry_price_pkr);
    const marginXp = num(pos.margin_xp);
    const backingXp = pos.margin_mode === 'cross' ? marginXp + num(atmXp) : marginXp;
    const movePct = backingXp / (marginXp * pos.leverage);
    return pos.direction === 'long'
      ? round2(entry * (1 - movePct))
      : round2(entry * (1 + movePct));
  }

  // Liquidation price (USDT markets — BTC and Gold): the price at which
  // the USDT loss equals the backing. Isolated: backing = staked margin
  // (USDT) only. Cross: backing = staked margin + available Game balance
  // (in XP, valued at the live XP price in USDT).
  function liquidationPriceBtc(pos, atmXp, xpUsdt) {
    const entry = num(pos.entry_price_usdt);
    const marginUsdt = num(pos.margin_usdt);
    const backingUsdt = pos.margin_mode === 'cross'
      ? marginUsdt + round2(num(atmXp) * (xpUsdt || 0))
      : marginUsdt;
    const movePct = marginUsdt ? backingUsdt / (marginUsdt * pos.leverage) : 0;
    return pos.direction === 'long'
      ? round2(entry * (1 - movePct))
      : round2(entry * (1 + movePct));
  }

  // Close one open position inside the caller's transaction. pnl is the
  // precomputed P/L for the position's market ({ pnlXp, pnlPkr? } for XP,
  // { pnlXp, pnlUsdt } for BTC). reason: 'manual' | 'tp' | 'sl' |
  // 'liquidation'. For TP / SL / manual the member gets margin + P/L
  // back into the GAME balance; on liquidation the margin is lost
  // (cross: the available Game balance backing it is lost too).
  // HOUSE SETTLEMENT (fixed supply 10,000 — no minting): the root/house
  // account is the counterparty. Wins are paid FROM the house ATM,
  // losses and liquidated margins go TO the house ATM (one
  // 'house_settlement' ledger row on the house account, so its ledger
  // reconciles). A win the house cannot cover throws
  // 'house_insufficient' — the close fails and the position stays open,
  // never paid by minting. The house account's OWN trades settle
  // internally (it is both sides): only the staked margin returns to
  // its ATM, the P/L is house money either way.
  async function closePositionTx(c, pos, account, pnl, reason) {
    const marginXp = num(pos.margin_xp);
    let creditXp = 0;
    let finalPnlXp = pnl.pnlXp;
    const crossWiped = reason === 'liquidation' && pos.margin_mode === 'cross';
    if (reason === 'liquidation') {
      // Loss is capped at the backing: isolated loses the margin only;
      // cross loses the margin + the Game balance that backed it.
      finalPnlXp = crossWiped
        ? -round2(marginXp + num(account.game_xp))
        : -marginXp;
      creditXp = 0;
    } else {
      creditXp = round2(marginXp + pnl.pnlXp);
    }
    const root = await getRootAccount(c);
    const rootId = root.rows.length ? root.rows[0].id : null;
    const isHouseTrade = rootId !== null && account.id === rootId;
    let atmAfter = num(account.atm_xp);
    let gameAfter = num(account.game_xp);
    if (isHouseTrade) {
      // The house's own trade settles internally (it is both sides):
      // only the staked margin returns, to the house ATM.
      atmAfter = round2(num(account.atm_xp) + marginXp);
      await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [atmAfter, account.id]);
    } else {
      // House delta: win -> house pays (-pnl); loss -> house collects
      // (-pnl, positive); liquidation -> house collects the lost
      // margin (+ wiped Game balance on cross).
      const houseDelta = reason === 'liquidation' ? -finalPnlXp : -round2(pnl.pnlXp);
      if (houseDelta !== 0) {
        const rootAtm = rootId !== null ? num(root.rows[0].atm_xp) : 0;
        if (houseDelta < 0 && (rootId === null || rootAtm < -houseDelta)) {
          throw Object.assign(new Error('house_insufficient'), { code: 'house_insufficient' });
        }
        if (rootId !== null) {
          const rootAfter = round2(rootAtm + houseDelta);
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, rootId]);
          await ledger(c, rootId, 'house_settlement', houseDelta, 'atm', rootAfter,
            'Trade settlement: ' + (pos.market || 'xp') + ' ' + pos.direction.toUpperCase() + ' ' + pos.leverage + 'x (' + reason + ') — ' + account.name, 'position', pos.id);
        }
      }
      // Trade proceeds (margin + P/L) return to the GAME balance —
      // never to ATM. On a cross liquidation the Game balance backing
      // the position is wiped to 0.
      if (crossWiped) {
        await c.query('UPDATE accounts SET game_xp = 0 WHERE id = $1', [account.id]);
        gameAfter = 0;
      } else if (creditXp !== 0) {
        gameAfter = round2(num(account.game_xp) + creditXp);
        await c.query('UPDATE accounts SET game_xp = $1 WHERE id = $2', [gameAfter, account.id]);
      }
    }
    await c.query(
      `UPDATE positions SET status = 'closed', closed_at = now(), close_reason = $1, pnl_xp = $2 WHERE id = $3`,
      [reason, finalPnlXp, pos.id]
    );
    const marketLabel = (pos.market || 'xp') === 'btc' ? 'BTC ' : (pos.market || 'xp') === 'gold' ? 'Gold ' : '';
    const note = 'Closed ' + marketLabel + pos.direction.toUpperCase() + ' ' + pos.leverage + 'x (' + reason + ') — P/L ' + finalPnlXp + ' XP';
    await ledger(c, account.id, reason === 'liquidation' ? 'position_liquidated' : 'position_close',
      creditXp, isHouseTrade ? 'atm' : 'game', isHouseTrade ? atmAfter : gameAfter, note, 'position', pos.id);
    return { pnlXp: finalPnlXp, pnlPkr: pnl.pnlPkr ?? null, pnlUsdt: pnl.pnlUsdt ?? null, creditXp, atmAfter, gameAfter };
  }

  // Evaluate all open positions of one account against the current live
  // prices and close any that hit TP / SL / liquidation. prices =
  // { xpPkr, btcUsd, goldUsd, xpUsdt }. Runs inside one transaction; returns the
  // closed positions with their reasons. A market whose price is missing
  // is skipped (its positions stay open) — never closed on a stale price.
  async function evaluatePositions(pool, accountId, prices) {
    const closed = [];
    await withTx(async (c) => {
      const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [accountId]);
      if (!acc.rows.length) return;
      const a = acc.rows[0];
      const open = await c.query(
        "SELECT * FROM positions WHERE account_id = $1 AND status = 'open' ORDER BY opened_at ASC",
        [accountId]
      );
      for (const pos of open.rows) {
        const market = pos.market || 'xp';
        let reason = null;
        let pnl = null;
        if (market === 'btc' || market === 'gold') {
          // USDT markets (BTC + Gold): same math, only the live price differs.
          const current = market === 'btc' ? prices.btcUsd : prices.goldUsd;
          const xpUsdt = prices.xpUsdt;
          if (!current || !xpUsdt) continue;
          pnl = positionPnlBtc(pos, current, xpUsdt);
          const tp = pos.tp_price_usdt ? num(pos.tp_price_usdt) : null;
          const sl = pos.sl_price_usdt ? num(pos.sl_price_usdt) : null;
          if (tp !== null && ((pos.direction === 'long' && current >= tp) || (pos.direction === 'short' && current <= tp))) reason = 'tp';
          else if (sl !== null && ((pos.direction === 'long' && current <= sl) || (pos.direction === 'short' && current >= sl))) reason = 'sl';
          else {
            // Liquidation: USDT loss equals the backing (isolated: margin
            // only; cross: margin + available Game balance, valued now).
            const backingUsdt = pos.margin_mode === 'cross'
              ? pnl.marginUsdt + round2(num(a.game_xp) * xpUsdt)
              : pnl.marginUsdt;
            if (pnl.pnlUsdt <= -backingUsdt) reason = 'liquidation';
          }
        } else {
          const current = prices.xpPkr;
          if (!current) continue;
          pnl = positionPnl(pos, current);
          const tp = pos.tp_price_pkr ? num(pos.tp_price_pkr) : null;
          const sl = pos.sl_price_pkr ? num(pos.sl_price_pkr) : null;
          if (tp !== null && ((pos.direction === 'long' && current >= tp) || (pos.direction === 'short' && current <= tp))) reason = 'tp';
          else if (sl !== null && ((pos.direction === 'long' && current <= sl) || (pos.direction === 'short' && current >= sl))) reason = 'sl';
          else {
            // Liquidation: loss equals the backing (isolated: margin only;
            // cross: margin + available Game balance, valued now).
            const backingPkr = pos.margin_mode === 'cross'
              ? pnl.marginPkr + round2(num(a.game_xp) * current)
              : pnl.marginPkr;
            if (pnl.pnlPkr <= -backingPkr) reason = 'liquidation';
          }
        }
        if (reason) {
          // A win the house cannot cover must not fail the whole
          // evaluation (one transaction): skip the close and leave the
          // position open — the member can close it once the house is
          // funded. Liquidations always settle (the house collects).
          if (reason !== 'liquidation' && pnl.pnlXp > 0) {
            const root = await getRootAccount(c);
            if (!root.rows.length || num(root.rows[0].atm_xp) < pnl.pnlXp) {
              console.warn('house cannot cover win on position ' + pos.id + ' — left open');
              continue;
            }
          }
          const out = await closePositionTx(c, pos, a, pnl, reason);
          closed.push({ id: pos.id, reason, ...out });
          a.atm_xp = out.atmAfter;
          a.game_xp = out.gameAfter;
        }
      }
    });
    return closed;
  }

  r.post('/positions/open', needMember, async (req, res) => {
    const direction = String(req.body.direction || '').toLowerCase();
    const marginXp = round2(num(req.body.marginXp));
    const leverage = parseInt(req.body.leverage, 10);
    const marginMode = String(req.body.marginMode || 'isolated').toLowerCase();
    const market = String(req.body.market || 'xp').toLowerCase();
    const tp = req.body.tp === null || req.body.tp === undefined || req.body.tp === '' ? null : round2(num(req.body.tp));
    const sl = req.body.sl === null || req.body.sl === undefined || req.body.sl === '' ? null : round2(num(req.body.sl));
    if (!['long', 'short'].includes(direction)) return bad(res, 400, 'direction_invalid');
    if (!marginXp || marginXp < 10) return bad(res, 400, 'min_margin_10');
    if (!POSITION_LEVERAGES.includes(leverage)) return bad(res, 400, 'leverage_invalid');
    if (!['isolated', 'cross'].includes(marginMode)) return bad(res, 400, 'margin_mode_invalid');
    if (!['xp', 'btc', 'gold'].includes(market)) return bad(res, 400, 'market_invalid');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      // Game balance ONLY: the margin comes from the Game balance,
      // never directly from ATM. Below the margin -> transfer first
      // (minimum 10 XP per transfer).
      if (num(a.game_xp) < marginXp) return bad(res, 400, 'insufficient_game');
      const xp = await getXpPrice(pool);
      if (!xp.xpPkr) return bad(res, 503, 'price_unavailable');
      // Entry + TP/SL in the market's own quote currency: PKR for XP,
      // USDT for BTC/Gold (live Binance price; margin converted to USDT
      // at the live XP price).
      let entry, entryPkr = null, entryUsdt = null, tpPkr = null, tpUsdt = null, slPkr = null, slUsdt = null, marginUsdt = null;
      if (market === 'btc') {
        const btc = await getBtcUsd(pool);
        if (!btc.btcUsd || !xp.xpUsdt) return bad(res, 503, 'price_unavailable');
        entry = btc.btcUsd;
        entryUsdt = entry;
        marginUsdt = round2(marginXp * xp.xpUsdt);
        tpUsdt = tp; slUsdt = sl;
      } else if (market === 'gold') {
        const gold = await getGoldUsd(pool);
        if (!gold.goldUsd || !xp.xpUsdt) return bad(res, 503, 'price_unavailable');
        entry = gold.goldUsd;
        entryUsdt = entry;
        marginUsdt = round2(marginXp * xp.xpUsdt);
        tpUsdt = tp; slUsdt = sl;
      } else {
        entry = xp.xpPkr;
        entryPkr = entry;
        tpPkr = tp; slPkr = sl;
      }
      // TP / SL must be on the correct side of the entry price.
      if (tp !== null && ((direction === 'long' && tp <= entry) || (direction === 'short' && tp >= entry))) return bad(res, 400, 'tp_sl_invalid');
      if (sl !== null && ((direction === 'long' && sl >= entry) || (direction === 'short' && sl <= entry))) return bad(res, 400, 'tp_sl_invalid');
      const out = await withTx(async (c) => {
        const gameAfter = round2(num(a.game_xp) - marginXp);
        await c.query('UPDATE accounts SET game_xp = $1 WHERE id = $2', [gameAfter, a.id]);
        const note = market === 'btc'
          ? 'Opened BTC ' + direction.toUpperCase() + ' ' + leverage + 'x, margin ' + marginXp + ' XP @ $' + entry + ' USDT'
          : market === 'gold'
          ? 'Opened Gold ' + direction.toUpperCase() + ' ' + leverage + 'x, margin ' + marginXp + ' XP @ $' + entry + ' USDT'
          : 'Opened ' + direction.toUpperCase() + ' ' + leverage + 'x, margin ' + marginXp + ' XP @ ' + entry + ' PKR';
        await ledger(c, a.id, 'position_open', -marginXp, 'game', gameAfter, note, 'position', null);
        const ins = await c.query(
          `INSERT INTO positions (account_id, market, direction, margin_xp, margin_usdt, leverage, margin_mode, entry_price_pkr, entry_price_usdt, tp_price_pkr, tp_price_usdt, sl_price_pkr, sl_price_usdt)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
          [a.id, market, direction, marginXp, marginUsdt, leverage, marginMode, entryPkr, entryUsdt, tpPkr, tpUsdt, slPkr, slUsdt]
        );
        return { positionId: ins.rows[0].id, gameAfter };
      });
      res.json({ ok: true, ...out, market, direction, marginXp, marginUsdt, leverage, marginMode, entryPricePkr: entryPkr, entryPriceUsdt: entryUsdt, tpPricePkr: tpPkr, tpPriceUsdt: tpUsdt, slPricePkr: slPkr, slPriceUsdt: slUsdt, status: 'open' });
    } catch (e) {
      console.error('position open error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/positions/close', needMember, async (req, res) => {
    const positionId = parseInt(req.body.positionId, 10);
    if (!positionId) return bad(res, 400, 'position_required');
    try {
      const xp = await getXpPrice(pool);
      const btc = await getBtcUsd(pool);
      const gold = await getGoldUsd(pool);
      if (!xp.xpPkr) return bad(res, 503, 'price_unavailable');
      // Evaluate first: TP / SL / liquidation may already have closed it.
      await evaluatePositions(pool, req.account.id, { xpPkr: xp.xpPkr, btcUsd: btc.btcUsd, goldUsd: gold.goldUsd, xpUsdt: xp.xpUsdt });
      const out = await withTx(async (c) => {
        const g = await c.query('SELECT * FROM positions WHERE id = $1 AND account_id = $2', [positionId, req.account.id]);
        if (!g.rows.length) throw Object.assign(new Error('position_not_found'), { code: 'position_not_found' });
        const pos = g.rows[0];
        if (pos.status !== 'open') {
          return { alreadyClosed: true, status: pos.status, closeReason: pos.close_reason, pnlXp: num(pos.pnl_xp) };
        }
        const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [req.account.id]);
        const market = pos.market || 'xp';
        let pnl;
        if (market === 'btc') {
          if (!btc.btcUsd || !xp.xpUsdt) throw Object.assign(new Error('price_unavailable'), { code: 'price_unavailable' });
          pnl = positionPnlBtc(pos, btc.btcUsd, xp.xpUsdt);
        } else if (market === 'gold') {
          if (!gold.goldUsd || !xp.xpUsdt) throw Object.assign(new Error('price_unavailable'), { code: 'price_unavailable' });
          pnl = positionPnlBtc(pos, gold.goldUsd, xp.xpUsdt);
        } else {
          pnl = positionPnl(pos, xp.xpPkr);
        }
        const r2 = await closePositionTx(c, pos, acc.rows[0], pnl, 'manual');
        return { alreadyClosed: false, ...r2 };
      });
      res.json({ ok: true, positionId, ...out });
    } catch (e) {
      if (e.code === 'price_unavailable') return bad(res, 503, e.code);
      if (e.code) return bad(res, 400, e.code);
      console.error('position close error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/positions', needMember, async (req, res) => {
    try {
      const xp = await getXpPrice(pool);
      const btc = await getBtcUsd(pool);
      const gold = await getGoldUsd(pool);
      const prices = { xpPkr: xp.xpPkr, btcUsd: btc.btcUsd, goldUsd: gold.goldUsd, xpUsdt: xp.xpUsdt };
      if (prices.xpPkr || prices.btcUsd || prices.goldUsd) await evaluatePositions(pool, req.account.id, prices);
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const open = await pool.query(
        "SELECT * FROM positions WHERE account_id = $1 AND status = 'open' ORDER BY opened_at ASC",
        [req.account.id]
      );
      const closed = await pool.query(
        "SELECT * FROM positions WHERE account_id = $1 AND status = 'closed' ORDER BY closed_at DESC LIMIT 20",
        [req.account.id]
      );
      const pub = (pos) => {
        const market = pos.market || 'xp';
        const base = {
          id: pos.id, market, direction: pos.direction, marginXp: num(pos.margin_xp),
          marginUsdt: pos.margin_usdt ? num(pos.margin_usdt) : null,
          leverage: pos.leverage, marginMode: pos.margin_mode,
          entryPricePkr: pos.entry_price_pkr ? num(pos.entry_price_pkr) : null,
          entryPriceUsdt: pos.entry_price_usdt ? num(pos.entry_price_usdt) : null,
          tpPricePkr: pos.tp_price_pkr ? num(pos.tp_price_pkr) : null,
          tpPriceUsdt: pos.tp_price_usdt ? num(pos.tp_price_usdt) : null,
          slPricePkr: pos.sl_price_pkr ? num(pos.sl_price_pkr) : null,
          slPriceUsdt: pos.sl_price_usdt ? num(pos.sl_price_usdt) : null,
          status: pos.status, openedAt: pos.opened_at,
          closedAt: pos.closed_at, closeReason: pos.close_reason,
          pnlXp: num(pos.pnl_xp),
        };
        if (pos.status === 'open') {
          if (market === 'btc' && prices.btcUsd && prices.xpUsdt) {
            const p = positionPnlBtc(pos, prices.btcUsd, prices.xpUsdt);
            base.currentPriceUsdt = prices.btcUsd;
            base.pnlUsdt = p.pnlUsdt; base.pnlXp = p.pnlXp; base.pnlPct = p.pnlPct;
            base.notionalUsdt = p.notionalUsdt;
            base.liquidationPriceUsdt = liquidationPriceBtc(pos, a.game_xp, prices.xpUsdt);
          } else if (market === 'gold' && prices.goldUsd && prices.xpUsdt) {
            const p = positionPnlBtc(pos, prices.goldUsd, prices.xpUsdt);
            base.currentPriceUsdt = prices.goldUsd;
            base.pnlUsdt = p.pnlUsdt; base.pnlXp = p.pnlXp; base.pnlPct = p.pnlPct;
            base.notionalUsdt = p.notionalUsdt;
            base.liquidationPriceUsdt = liquidationPriceBtc(pos, a.game_xp, prices.xpUsdt);
          } else if (market !== 'btc' && market !== 'gold' && prices.xpPkr) {
            const p = positionPnl(pos, prices.xpPkr);
            base.currentPricePkr = prices.xpPkr;
            base.pnlPkr = p.pnlPkr; base.pnlXp = p.pnlXp; base.pnlPct = p.pnlPct;
            base.notionalPkr = p.notionalPkr;
            base.liquidationPricePkr = liquidationPrice(pos, a.game_xp, prices.xpPkr);
          }
        }
        return base;
      };
      res.json({ ok: true, currentPricePkr: prices.xpPkr, btcUsd: prices.btcUsd, xpUsdt: prices.xpUsdt, atmXp: num(a.atm_xp), gameXp: num(a.game_xp), open: open.rows.map(pub), closed: closed.rows.map(pub) });
    } catch (e) {
      console.error('positions error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });


  // ---------- lucky wheel ----------
  r.post('/wheel', needMember, async (req, res) => {
    const pick = parseInt(req.body.pick, 10);
    const bet = Math.floor(num(req.body.bet));
    if (Number.isNaN(pick) || pick < 0 || pick > 9) return bad(res, 400, 'pick_0_9');
    if (!bet || bet < 10) return bad(res, 400, 'min_bet_10');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      // Game balance ONLY: the bet comes from the Game balance, never
      // directly from ATM. Below the bet -> transfer first (min 10 XP).
      if (num(a.game_xp) < bet) return bad(res, 400, 'insufficient_game');
      // House rule (fixed supply): the house must hold the maximum
      // payout (bet x 10) BEFORE the spin starts — otherwise the bet
      // is rejected. Wins are paid from the house ATM, lost stakes go
      // to the house ATM (never minted).
      const rootPre = await getRootAccount(pool);
      if (!rootPre.rows.length || num(rootPre.rows[0].atm_xp) < bet * 10) {
        return bad(res, 400, 'house_insufficient');
      }
      const result = require('crypto').randomInt(0, 10);
      const won = result === pick;
      const payout = won ? bet * 10 : 0;
      const out = await withTx(async (c) => {
        let gameAfter = round2(num(a.game_xp) - bet);
        if (won) gameAfter = round2(gameAfter + payout);
        await c.query('UPDATE accounts SET game_xp = $1 WHERE id = $2', [gameAfter, a.id]);
        await ledger(c, a.id, 'wheel_bet', -bet, 'game', gameAfter, 'Wheel bet on ' + pick, 'wheel', null);
        if (won) await ledger(c, a.id, 'wheel_win', payout, 'game', gameAfter, 'Wheel 10x win on ' + pick, 'wheel', null);
        // House side: the stake always goes to the house; a win is paid
        // out of the house. Net house change = bet - payout. The
        // in-transaction check is the real guard (the pre-check above is
        // only a fast path): if the house cannot cover the win, the
        // whole spin rolls back — the member keeps their stake.
        const root = await getRootAccount(c);
        if (root.rows.length) {
          const houseNet = round2(bet - payout);
          const rootAfter = round2(num(root.rows[0].atm_xp) + houseNet);
          if (rootAfter < 0) throw Object.assign(new Error('house_insufficient'), { code: 'house_insufficient' });
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
          await ledger(c, root.rows[0].id, 'house_settlement', houseNet, 'atm', rootAfter,
            'Wheel settlement: ' + (won ? 'paid ' + payout + ' XP win' : 'kept ' + bet + ' XP stake') + ' (' + a.name + ')', 'wheel', null);
        }
        const s = await c.query(
          'INSERT INTO wheel_spins (account_id, pick, result, bet_xp, payout_xp, won) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
          [a.id, pick, result, bet, payout, won]
        );
        return { spinId: s.rows[0].id, gameAfter };
      });
      res.json({ ok: true, pick, result, won, payout, ...out });
    } catch (e) {
      if (e.code === 'house_insufficient') return bad(res, 400, 'house_insufficient');
      console.error('wheel error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- code breaker (logical game: guess the secret 4-digit code) ----------
  // Mastermind feedback: exact = right digit in the right place; partial =
  // right digit in the wrong place. Duplicates are counted once each —
  // exact matches are removed first, then remaining digits are matched.
  function codeBreakerFeedback(secret, guess) {
    const s = secret.split('');
    const g = guess.split('');
    let exact = 0;
    const sLeft = [];
    const gLeft = [];
    for (let i = 0; i < 4; i++) {
      if (s[i] === g[i]) exact++;
      else { sLeft.push(s[i]); gLeft.push(g[i]); }
    }
    let partial = 0;
    for (const d of gLeft) {
      const j = sLeft.indexOf(d);
      if (j !== -1) { partial++; sLeft.splice(j, 1); }
    }
    return { exact, partial };
  }

  // Win bonus by attempts used: 1-4 tries = 5x, 5-6 = 3x, 7-8 = 2x.
  function codeBreakerMultiplier(attemptsUsed) {
    if (attemptsUsed <= 4) return 5;
    if (attemptsUsed <= 6) return 3;
    return 2;
  }

  // The secret is NEVER in any response while the game is open — only once
  // it ends (won / lost) is it revealed.
  function publicGame(g) {
    const finished = g.status !== 'in_progress';
    return {
      id: g.id,
      stake: num(g.stake_xp),
      attemptsUsed: g.attempts_used,
      attemptsLeft: 8 - g.attempts_used,
      status: g.status,
      payout: num(g.payout_xp),
      secret: finished ? g.secret : null,
      createdAt: g.created_at,
      resolvedAt: g.resolved_at,
    };
  }

  r.post('/codebreaker/start', needMember, async (req, res) => {
    const stake = Math.floor(num(req.body.stake));
    if (!stake || stake < 10) return bad(res, 400, 'min_bet_10');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      // Game balance ONLY: the stake comes from the Game balance, never
      // directly from ATM. Below the stake -> transfer first (min 10 XP).
      if (num(a.game_xp) < stake) return bad(res, 400, 'insufficient_game');
      // House rule (fixed supply): the house must hold the maximum
      // payout (stake x 5, the 1–4 tries tier) BEFORE the game starts
      // — otherwise the stake is rejected. The stake goes to the house
      // ATM at the start; a win is paid out of the house ATM.
      const rootPre = await getRootAccount(pool);
      if (!rootPre.rows.length || num(rootPre.rows[0].atm_xp) < stake * 5) {
        return bad(res, 400, 'house_insufficient');
      }
      // Secret: 4 digits, each 0-9, crypto random (leading zeros allowed).
      const crypto = require('crypto');
      let secret = '';
      for (let i = 0; i < 4; i++) secret += String(crypto.randomInt(0, 10));
      const out = await withTx(async (c) => {
        const gameAfter = round2(num(a.game_xp) - stake);
        await c.query('UPDATE accounts SET game_xp = $1 WHERE id = $2', [gameAfter, a.id]);
        await ledger(c, a.id, 'codebreaker_bet', -stake, 'game', gameAfter, 'Code Breaker stake', 'codebreaker', null);
        const root = await getRootAccount(c);
        if (root.rows.length) {
          const rootAfter = round2(num(root.rows[0].atm_xp) + stake);
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
          await ledger(c, root.rows[0].id, 'house_settlement', stake, 'atm', rootAfter,
            'Code Breaker stake held (' + a.name + ')', 'codebreaker', null);
        }
        const g = await c.query(
          'INSERT INTO code_breaker_games (account_id, secret, stake_xp) VALUES ($1,$2,$3) RETURNING id',
          [a.id, secret, stake]
        );
        return { gameId: g.rows[0].id, gameAfter };
      });
      res.json({ ok: true, ...out, stake, attemptsLeft: 8 });
    } catch (e) {
      console.error('codebreaker start error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/codebreaker/guess', needMember, async (req, res) => {
    const gameId = parseInt(req.body.gameId, 10);
    const guess = String(req.body.guess || '').trim();
    if (!gameId) return bad(res, 400, 'game_required');
    if (!/^\d{4}$/.test(guess)) return bad(res, 400, 'guess_invalid');
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      if (a.status !== 'active') return bad(res, 403, 'account_not_active');
      const out = await withTx(async (c) => {
        const g = await c.query(
          'SELECT * FROM code_breaker_games WHERE id = $1 AND account_id = $2',
          [gameId, a.id]
        );
        if (!g.rows.length) throw Object.assign(new Error('game_not_found'), { code: 'game_not_found' });
        const game = g.rows[0];
        if (game.status !== 'in_progress') throw Object.assign(new Error('game_finished'), { code: 'game_finished' });
        const { exact, partial } = codeBreakerFeedback(game.secret, guess);
        const attemptsUsed = game.attempts_used + 1;
        let status = 'in_progress';
        let payout = 0;
        let gameAfter = num(a.game_xp);
        if (exact === 4) {
          status = 'won';
          const mult = codeBreakerMultiplier(attemptsUsed);
          payout = round2(num(game.stake_xp) * mult);
          // House-funded win: paid out of the house ATM. If the house
          // cannot cover it (its balance moved since the game started),
          // the guess fails and the attempt is not consumed — never
          // minted. The win returns to the GAME balance (never ATM).
          const root = await getRootAccount(c);
          if (!root.rows.length || num(root.rows[0].atm_xp) < payout) {
            throw Object.assign(new Error('house_insufficient'), { code: 'house_insufficient' });
          }
          const rootAfter = round2(num(root.rows[0].atm_xp) - payout);
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
          await ledger(c, root.rows[0].id, 'house_settlement', -payout, 'atm', rootAfter,
            'Code Breaker win paid (' + a.name + ', ' + mult + 'x)', 'codebreaker', game.id);
          gameAfter = round2(num(a.game_xp) + payout);
          await c.query('UPDATE accounts SET game_xp = $1 WHERE id = $2', [gameAfter, a.id]);
          await ledger(c, a.id, 'codebreaker_win', payout, 'game', gameAfter,
            'Code Breaker solved in ' + attemptsUsed + ' tries — ' + mult + 'x bonus', 'codebreaker', game.id);
        } else if (attemptsUsed >= 8) {
          status = 'lost';
        }
        await c.query(
          `UPDATE code_breaker_games SET attempts_used = $1, status = $2, payout_xp = $3,
           resolved_at = CASE WHEN $2 = 'in_progress' THEN NULL ELSE now() END WHERE id = $4`,
          [attemptsUsed, status, payout, game.id]
        );
        return { exact, partial, attemptsUsed, attemptsLeft: 8 - attemptsUsed, status, payout, gameAfter, secret: status === 'in_progress' ? null : game.secret };
      });
      res.json({ ok: true, gameId, ...out });
    } catch (e) {
      if (e.code) return bad(res, 400, e.code);
      console.error('codebreaker guess error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/codebreaker/history', needMember, async (req, res) => {
    try {
      const rows = await pool.query(
        'SELECT * FROM code_breaker_games WHERE account_id = $1 ORDER BY created_at DESC LIMIT 20',
        [req.account.id]
      );
      res.json({ ok: true, games: rows.rows.map(publicGame) });
    } catch (e) {
      console.error('codebreaker history error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- withdrawals (Cash or Game balance, min 30 XP, two-step:
  // PIN, then member OTP by email, then the request enters owner
  // approval). The member picks the source on the Withdraw page; the
  // chosen balance is checked and debited, the other is untouched. ----------
  // Payout is ONLY to a wallet address (USDT / dollar wallet) at the live
  // dollar rate, with a flat 0.2 XP fee (changed 2026-12-06).
  r.post('/withdraw', needMember, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    if (!amount || amount < 30) return bad(res, 400, 'min_30_xp');
    const sourceRaw = String(req.body.source || 'cash').trim().toLowerCase();
    if (sourceRaw !== 'cash' && sourceRaw !== 'game') return bad(res, 400, 'source_invalid');
    const source = sourceRaw;
    try {
      const a = (await pool.query('SELECT * FROM accounts WHERE id = $1', [req.account.id])).rows[0];
      const pinCheck = await checkMoneyPin(pool, req, a);
      if (pinCheck.error) return bad(res, pinCheck.status, pinCheck.error, { attemptsLeft: pinCheck.attemptsLeft, blocked: pinCheck.blocked });
      // 24h lock after a PIN change: no withdrawal at all.
      const lock = pinChangeLock(a);
      if (lock.locked) return bad(res, 403, 'withdraw_locked', { unlockAt: lock.unlockAt });
      // Resolve the wallet address: a saved wallet address wins; otherwise
      // the caller supplies the address directly.
      let walletAddress = String(req.body.walletAddress || '').trim();
      const payoutAccountId = parseInt(req.body.payoutAccountId, 10);
      if (payoutAccountId) {
        const pa = await pool.query(
          'SELECT * FROM payout_accounts WHERE id = $1 AND account_id = $2',
          [payoutAccountId, a.id]
        );
        if (!pa.rows.length) return bad(res, 400, 'payout_account_not_found');
        walletAddress = pa.rows[0].number;
      }
      if (!EVM_ADDR_RE.test(walletAddress)) return bad(res, 400, 'wallet_address_invalid');
      // The chosen balance must cover the amount plus other pending holds
      // from the SAME source — never the other balance, never ATM.
      const hold = await pendingWithdrawHold(pool, a.id, source);
      if (source === 'game') {
        if (num(a.game_xp) < amount + hold) return bad(res, 400, 'insufficient_game_balance');
      } else if (num(a.cash_xp) < amount + hold) return bad(res, 400, 'insufficient_cash');
      const xp = await getXpPrice(pool);
      const amountPkr = xp.xpPkr ? round2(amount * xp.xpPkr) : 0;
      // No owner approval code any more (removed 2026-12-06): approval is a
      // plain one-click action in the owner panel, so otp_code stays empty.
      const ins = await pool.query(
        `INSERT INTO withdrawals (account_id, method, account_number, amount_xp, amount_pkr, status, otp_code, otp_expires_at, source)
         VALUES ($1,'wallet',$2,$3,$4,'awaiting_member_otp','', NULL, $5) RETURNING id`,
        [a.id, walletAddress, amount, amountPkr, source]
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
      const emailSent = await emailCodeIfEmailChannel(a.email, memberCode, 'email', 'withdrawal', a.anti_phishing_code);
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
      if (email && email !== String(a.email || '').trim().toLowerCase()) return bad(res, 400, 'invalid_input');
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
      `SELECT id, method, source, account_number, amount_xp, amount_pkr, status, requested_at, decided_at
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

  // ---------- notifications feed (derived from the activity ledger) ----------
  // No new table for the events themselves: the feed is the member's own
  // ledger rows for the event kinds below, newest first. Read-state is
  // one timestamp per account (notification_seen): an event is unseen
  // while it is newer than the last "mark all seen".
  const NOTIF_KINDS = {
    referral_bonus: 'Referral bonus',
    withdrawal_sent: 'Withdrawal sent',
    withdrawal_rejected: 'Withdrawal rejected',
    position_close: 'Position closed',
    position_liquidated: 'Position liquidated',
    milestone_payout: 'Milestone payout',
    profit_share: 'Profit share',
    issue: 'XP issued',
  };
  r.get('/notifications', needMember, async (req, res) => {
    try {
      const kinds = Object.keys(NOTIF_KINDS);
      const ph = kinds.map((_, i) => '$' + (i + 2)).join(',');
      const rows = await pool.query(
        `SELECT id, kind, amount, wallet, balance_after, note, created_at FROM token_ledger
         WHERE account_id = $1 AND kind IN (${ph}) ORDER BY created_at DESC, id DESC LIMIT 30`,
        [req.account.id, ...kinds]
      );
      const seenRow = await pool.query('SELECT seen_at FROM notification_seen WHERE account_id = $1', [req.account.id]);
      const seenAt = seenRow.rows.length ? new Date(seenRow.rows[0].seen_at).getTime() : 0;
      const items = rows.rows.map((x) => ({
        id: x.id,
        kind: x.kind,
        title: NOTIF_KINDS[x.kind] || x.kind,
        text: x.note || '',
        amount: num(x.amount),
        wallet: x.wallet,
        createdAt: x.created_at,
        seen: seenAt > 0 && new Date(x.created_at).getTime() <= seenAt,
      }));
      res.json({ ok: true, notifications: items, unseenCount: items.filter((i) => !i.seen).length });
    } catch (e) {
      console.error('notifications error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/notifications/seen', needMember, async (req, res) => {
    try {
      await pool.query(
        `INSERT INTO notification_seen (account_id, seen_at) VALUES ($1, now())
         ON CONFLICT (account_id) DO UPDATE SET seen_at = now()`,
        [req.account.id]
      );
      res.json({ ok: true });
    } catch (e) {
      console.error('notifications seen error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  return r;
}

module.exports = router;

