// Owner routes — the hidden panel. There is no "Admin" word anywhere in the
// member-facing site or in these route paths; the panel is called "Owner".
// Owner access is PIN-gated. The PIN value is NEVER stored anywhere: it comes
// only from the ADMIN_PIN environment variable (Render -> Environment).
// If ADMIN_PIN is not set, owner login is refused with owner_pin_not_set.
const express = require('express');
const { getPool, withTx, num, statusTagFor, getRootAccount } = require('./db');
const { getXpPrice, getUsdPkr, getBtcUsd, getGoldUsd, round2 } = require('./prices');
const auth = require('./auth');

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

async function ownerAction(pool, action, targetAccountId, detail) {
  await pool.query(
    'INSERT INTO owner_actions (action, target_account_id, detail) VALUES ($1,$2,$3::jsonb)',
    [action, targetAccountId, JSON.stringify(detail || {})]
  );
}

function router() {
  const pool = getPool();
  const r = express.Router();
  const needOwner = auth.requireOwner(pool);

  // Owner login. PIN is checked against ADMIN_PIN (hashed in memory at boot).
  r.post('/login', async (req, res) => {
    if (!auth.ownerPinConfigured()) {
      return bad(res, 503, 'owner_pin_not_set');
    }
    const pin = String(req.body.pin || '');
    const okPin = await auth.verifyPin(pin, auth.getOwnerPinHash());
    if (!okPin) return bad(res, 401, 'login_failed');
    const token = await auth.createSession(pool, null, 'owner');
    res.json({ ok: true, token });
  });

  // Overview: stats, accounts, pending codes, pending withdrawals, purchases.
  r.get('/overview', needOwner, async (req, res) => {
    try {
      // Today's withdrawals use the Pakistan day boundary (PKT = UTC+5,
      // no DST). The range is computed in JS so the query works on both
      // Postgres and the pg-mem test database.
      const now = new Date();
      const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
      const dayStart = new Date(Date.UTC(pkt.getUTCFullYear(), pkt.getUTCMonth(), pkt.getUTCDate(), 0, 0, 0) - 5 * 60 * 60 * 1000);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
      const [counts, accounts, codes, wds, purs, led, miles, today, pendW] = await Promise.all([
        pool.query(`SELECT
          (SELECT COUNT(*) FROM accounts) AS accounts,
          (SELECT COUNT(*) FROM accounts WHERE verified) AS verified,
          (SELECT COALESCE(SUM(atm_xp),0) FROM accounts) AS total_atm,
          (SELECT COALESCE(SUM(cash_xp),0) FROM accounts) AS total_cash,
          (SELECT COUNT(*) FROM withdrawals WHERE status='pending') AS pending_withdrawals,
          (SELECT COUNT(*) FROM token_purchases WHERE status='pending') AS pending_purchases,
          (SELECT COUNT(*) FROM verification_codes WHERE used=FALSE AND expires_at > now()) AS pending_codes`),
        pool.query(`SELECT id, name, email, phone, referral_code, referred_by_id, verified, status,
          atm_xp, cash_xp, game_xp, gold_grams, fee_unlocked, milestone_reached, created_at
          FROM accounts ORDER BY created_at ASC`),
        pool.query(
          `SELECT vc.id, vc.code, vc.channel, vc.purpose, vc.expires_at, vc.created_at,
                  a.name, a.email, a.phone
           FROM verification_codes vc JOIN accounts a ON a.id = vc.account_id
           WHERE vc.used = FALSE AND vc.expires_at > now() ORDER BY vc.created_at DESC LIMIT 100`
        ),
        // Pending withdrawals: explicit columns — the old owner approval
        // code (otp_code) is never returned any more (removed 2026-12-06).
        pool.query(
          `SELECT w.id, w.account_id, w.method, w.source, w.account_number, w.amount_xp, w.amount_pkr,
                  w.status, w.requested_at, w.decided_at, a.name, a.email
           FROM withdrawals w JOIN accounts a ON a.id = w.account_id
           WHERE w.status = 'pending' ORDER BY w.requested_at ASC`
        ),
        pool.query(
          `SELECT p.*, a.name, a.email FROM token_purchases p JOIN accounts a ON a.id = p.account_id
           WHERE p.status = 'pending' ORDER BY p.created_at ASC`
        ),
        pool.query(
          `SELECT l.*, a.name FROM token_ledger l JOIN accounts a ON a.id = l.account_id
           ORDER BY l.created_at DESC LIMIT 50`
        ),
        pool.query(
          `SELECT m.*, a.name, a.email FROM milestone_payouts m JOIN accounts a ON a.id = m.account_id
           ORDER BY m.created_at DESC`
        ),
        pool.query(
          `SELECT
             (SELECT COUNT(*) FROM withdrawals WHERE status = 'sent' AND decided_at >= $1 AND decided_at < $2) AS today_sent_count,
             (SELECT COALESCE(SUM(amount_xp),0) FROM withdrawals WHERE status = 'sent' AND decided_at >= $1 AND decided_at < $2) AS today_sent_xp,
             (SELECT COALESCE(SUM(amount_xp),0) FROM withdrawals WHERE status = 'sent' AND decided_at >= $1 AND decided_at < $2 AND source = 'cash') AS today_sent_cash_xp,
             (SELECT COALESCE(SUM(amount_xp),0) FROM withdrawals WHERE status = 'sent' AND decided_at >= $1 AND decided_at < $2 AND source = 'game') AS today_sent_game_xp,
             (SELECT COALESCE(SUM(amount_usd),0) FROM withdrawals WHERE status = 'sent' AND decided_at >= $1 AND decided_at < $2) AS today_sent_usd,
             (SELECT COUNT(*) FROM withdrawals WHERE status = 'pending' AND requested_at >= $1 AND requested_at < $2) AS today_pending_count,
             (SELECT COALESCE(SUM(amount_pkr),0) FROM token_purchases WHERE status = 'approved' AND decided_at >= $1 AND decided_at < $2) AS today_pkr_received`,
          [dayStart.toISOString(), dayEnd.toISOString()]
        ),
        // Accounts with a withdrawal currently in progress (for status tags).
        pool.query(
          `SELECT DISTINCT account_id FROM withdrawals
           WHERE status IN ('pending','awaiting_member_otp')`
        ),
      ]);
      // Status tag per account (blue withdraw > green active > colourless
      // verified > unverified no tag), computed server-side.
      const pendIds = new Set(pendW.rows.map((r) => r.account_id));
      const accountsWithTag = accounts.rows.map((a) => ({
        ...a,
        statusTag: statusTagFor(a, pendIds.has(a.id)),
      }));
      res.json({
        ok: true,
        counts: counts.rows[0],
        todayPkrReceived: num(today.rows[0].today_pkr_received),
        todayWithdrawals: {
          sentCount: Number(today.rows[0].today_sent_count),
          sentXp: num(today.rows[0].today_sent_xp),
          sentCashXp: num(today.rows[0].today_sent_cash_xp),
          sentGameXp: num(today.rows[0].today_sent_game_xp),
          sentUsd: num(today.rows[0].today_sent_usd),
          pendingCount: Number(today.rows[0].today_pending_count),
        },
        accounts: accountsWithTag,
        pendingCodes: codes.rows,
        pendingWithdrawals: wds.rows,
        pendingPurchases: purs.rows,
        ledger: led.rows,
        milestones: miles.rows,
      });
    } catch (e) {
      console.error('overview error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Create an account directly (the FIRST / root account, and any account the
  // owner creates by hand). referralCode may be given (e.g. EXP-6CV2E3 for
  // the root account); otherwise one is generated. Owner-created accounts
  // are verified immediately.
  r.post('/create-account', needOwner, async (req, res) => {
    const { name, email, phone, pin, referralCode } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!name || String(name).trim().length < 2) return bad(res, 400, 'name_required');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return bad(res, 400, 'email_invalid');
    if (!/^\d{4,8}$/.test(String(pin || ''))) return bad(res, 400, 'pin_invalid');
    try {
      // One email = one account: the check is case-insensitive, so a
      // legacy case/whitespace variant of an existing email is refused
      // with a clear "email already in use" error. The referral-code
      // clash is a separate error.
      const emailExists = await pool.query('SELECT id FROM accounts WHERE LOWER(email) = $1', [cleanEmail]);
      if (emailExists.rows.length) return bad(res, 400, 'email_exists');
      const wantedCode = String(referralCode || '').trim().toUpperCase();
      if (wantedCode) {
        const codeExists = await pool.query('SELECT id FROM accounts WHERE referral_code = $1', [wantedCode]);
        if (codeExists.rows.length) return bad(res, 400, 'account_exists');
      }
      let code = String(referralCode || '').trim().toUpperCase();
      if (!code) {
        for (let i = 0; i < 5; i++) {
          code = auth.newReferralCode();
          const clash = await pool.query('SELECT id FROM accounts WHERE referral_code = $1', [code]);
          if (!clash.rows.length) break;
        }
      }
      const pinHash = await auth.hashPin(String(pin));
      const ins = await pool.query(
        `INSERT INTO accounts (name, email, phone, pin_hash, referral_code, verified, verified_at)
         VALUES ($1,$2,$3,$4,$5,TRUE,now()) RETURNING id`,
        [String(name).trim(), cleanEmail, String(phone || '').trim(), pinHash, code]
      );
      await ownerAction(pool, 'create_account', ins.rows[0].id, { email: cleanEmail, referralCode: code });
      res.json({ ok: true, accountId: ins.rows[0].id, referralCode: code });
    } catch (e) {
      console.error('create-account error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Issue XP to an account. FIXED SUPPLY 10,000 — no minting: the XP
  // comes out of the root/house account's ATM (the owner's own account),
  // so issuing is a transfer from the house, not new supply. Fails with
  // house_insufficient when the house balance cannot cover the amount.
  // The member's ledger note stays neutral ("XP issued") — the member
  // sees the credit, never who issued it (see README: invisibility).
  r.post('/issue-tokens', needOwner, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    const wallet = req.body.wallet === 'cash' ? 'cash' : 'atm';
    const email = String(req.body.email || '').trim().toLowerCase();
    const note = String(req.body.note || 'XP issued').slice(0, 200);
    if (!amount || amount < 1) return bad(res, 400, 'min_1_xp');
    if (!email) return bad(res, 400, 'email_required');
    try {
      const out = await withTx(async (c) => {
        const acc = await c.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [email]);
        if (!acc.rows.length) throw Object.assign(new Error('account_not_found'), { code: 'account_not_found' });
        const a = acc.rows[0];
        if (a.status !== 'active') throw Object.assign(new Error('account_not_active'), { code: 'account_not_active' });
        const root = await getRootAccount(c);
        if (!root.rows.length || num(root.rows[0].atm_xp) < amount) {
          throw Object.assign(new Error('house_insufficient'), { code: 'house_insufficient' });
        }
        // Deduct from the house, then credit the member. When the
        // member IS the house account the two legs net to zero.
        const rootAfter = round2(num(root.rows[0].atm_xp) - amount);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
        const col = wallet === 'cash' ? 'cash_xp' : 'atm_xp';
        const after = round2(num(a[col]) + amount);
        await c.query(`UPDATE accounts SET ${col} = $1 WHERE id = $2`, [after, a.id]);
        await ledger(c, a.id, 'issue', amount, wallet, after, note, 'owner', null);
        return { accountId: a.id, balanceAfter: after };
      });
      await ownerAction(pool, 'issue_tokens', out.accountId, { email, amount, wallet });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code === 'account_not_found' || e.code === 'account_not_active' || e.code === 'house_insufficient') return bad(res, 400, e.code);
      console.error('issue-tokens error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Approve / reject a token purchase (receipt verified by the owner).
  r.post('/approve-purchase', needOwner, async (req, res) => {
    const purchaseId = parseInt(req.body.purchaseId, 10);
    const approve = req.body.approve === true;
    if (!purchaseId) return bad(res, 400, 'purchase_required');
    try {
      const out = await withTx(async (c) => {
        const p = await c.query('SELECT * FROM token_purchases WHERE id = $1', [purchaseId]);
        if (!p.rows.length) throw Object.assign(new Error('purchase_not_found'), { code: 'purchase_not_found' });
        const pur = p.rows[0];
        if (pur.status !== 'pending') throw Object.assign(new Error('already_decided'), { code: 'already_decided' });
        await c.query("UPDATE token_purchases SET status = $1, decided_at = now() WHERE id = $2", [approve ? 'approved' : 'rejected', purchaseId]);
        if (approve) {
          const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [pur.account_id]);
          const a = acc.rows[0];
          // House-funded (fixed supply): the member paid real money, so
          // the XP comes out of the house ATM — never minted. Fails when
          // the house cannot cover the purchase.
          const root = await getRootAccount(c);
          if (!root.rows.length || num(root.rows[0].atm_xp) < num(pur.amount_xp)) {
            throw Object.assign(new Error('house_insufficient'), { code: 'house_insufficient' });
          }
          const rootAfter = round2(num(root.rows[0].atm_xp) - num(pur.amount_xp));
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
          const after = round2(num(a.atm_xp) + num(pur.amount_xp));
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [after, a.id]);
          await ledger(c, a.id, 'purchase', num(pur.amount_xp), 'atm', after, 'Token purchase approved (' + pur.method + ')', 'purchase', purchaseId);
          return { credited: num(pur.amount_xp), balanceAfter: after };
        }
        return { credited: 0 };
      });
      await ownerAction(pool, 'approve_purchase', null, { purchaseId, approve });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code) return bad(res, 400, e.code);
      console.error('approve-purchase error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ONE-CLICK withdrawal approval: the owner taps "Approve & Send" once.
  // No approval code any more (removed 2026-12-06) — approval is a plain
  // one-call action. Payout goes to the member's wallet address (USDT /
  // dollar wallet) at the live dollar rate, with a flat 0.2 XP fee
  // deducted from the amount (net XP = amount - 0.2). The full withdrawn
  // amount still credits the root account; the member is paid the USD
  // value of the NET XP. On success the withdrawal is marked Sent, the
  // member's CHOSEN balance (Cash or Game) is debited, and the receipt
  // (method, source, wallet address, XP amount, fee, net XP, USD, time)
  // is returned. Direct ATM withdrawals carry a 15 XP fee, charged here
  // from the same chosen balance.
  r.post('/approve-withdrawal', needOwner, async (req, res) => {
    const withdrawalId = parseInt(req.body.withdrawalId, 10);
    const directAtm = req.body.directAtm === true; // 15 XP fee route
    if (!withdrawalId) return bad(res, 400, 'withdrawal_required');
    try {
      const xp = await getXpPrice(pool);
      const usdPkr = await getUsdPkr(pool);
      const out = await withTx(async (c) => {
        const w = await c.query('SELECT * FROM withdrawals WHERE id = $1', [withdrawalId]);
        if (!w.rows.length) throw Object.assign(new Error('withdrawal_not_found'), { code: 'withdrawal_not_found' });
        const wd = w.rows[0];
        if (wd.status !== 'pending') throw Object.assign(new Error('already_decided'), { code: 'already_decided' });
        const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [wd.account_id]);
        const a = acc.rows[0];
        // The chosen source (Cash or Game) must still cover this
        // withdrawal plus other pending holds from the SAME source.
        const source = wd.source === 'game' ? 'game' : 'cash';
        const hold = await c.query(
          "SELECT COALESCE(SUM(amount_xp),0) AS s FROM withdrawals WHERE account_id = $1 AND status = 'pending' AND id <> $2 AND source = $3",
          [a.id, withdrawalId, source]
        );
        const directFeeXp = directAtm ? 15 : 0;
        const sourceBal = source === 'game' ? num(a.game_xp) : num(a.cash_xp);
        if (sourceBal < num(wd.amount_xp) + num(hold.rows[0].s) + directFeeXp) {
          throw Object.assign(new Error(source === 'game' ? 'insufficient_game_balance' : 'insufficient_cash'), { code: source === 'game' ? 'insufficient_game_balance' : 'insufficient_cash' });
        }
        // Flat 0.2 XP fee on every withdrawal, deducted from the amount.
        const feeXp = 0.2;
        const netXp = round2(num(wd.amount_xp) - feeXp);
        const amountUsd = (xp.xpPkr && usdPkr) ? round2(netXp * xp.xpPkr / usdPkr) : null;
        const sourceAfter = round2(sourceBal - num(wd.amount_xp) - directFeeXp);
        const cashAfter = source === 'game' ? num(a.cash_xp) : sourceAfter;
        if (source === 'game') await c.query('UPDATE accounts SET game_xp = $1 WHERE id = $2', [sourceAfter, a.id]);
        else await c.query('UPDATE accounts SET cash_xp = $1 WHERE id = $2', [sourceAfter, a.id]);
        await c.query("UPDATE withdrawals SET status = 'sent', decided_at = now(), amount_usd = $1 WHERE id = $2", [amountUsd === null ? 0 : amountUsd, withdrawalId]);
        await ledger(c, a.id, 'withdrawal_sent', -num(wd.amount_xp), source, sourceAfter,
          'Withdrawal sent to wallet ' + wd.account_number + (directAtm ? ' (direct ATM, 15 XP fee)' : ''), 'withdrawal', withdrawalId);
        await ledger(c, a.id, 'withdrawal_fee', -feeXp, source, sourceAfter, 'Withdrawal fee (0.2 XP)', 'withdrawal', withdrawalId);
        if (directFeeXp) {
          await ledger(c, a.id, 'withdrawal_fee', -directFeeXp, source, sourceAfter, 'Direct ATM withdrawal fee', 'withdrawal', withdrawalId);
        }
        // Withdrawn coins go to the root (owner) account's ATM — same
        // wallet as the one-time ATM->Cash fee. This is behind the scenes:
        // the member's screen never says the tokens go to the owner.
        const root = await getRootAccount(c);
        if (root.rows.length) {
          const rootCredit = round2(num(wd.amount_xp) + directFeeXp);
          const rootAfter = round2(num(root.rows[0].atm_xp) + rootCredit);
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
          await ledger(c, root.rows[0].id, 'withdrawal_in', rootCredit, 'atm', rootAfter,
            'Withdrawal received from ' + a.name, 'withdrawal', withdrawalId);
        }
        return {
          method: wd.method,
          source,
          accountNumber: wd.account_number,
          amountXp: num(wd.amount_xp),
          amountPkr: num(wd.amount_pkr),
          feeXp,
          directFeeXp,
          netXp,
          amountUsd,
          sentAt: new Date().toISOString(),
          cashAfter,
          sourceAfter,
        };
      });
      await ownerAction(pool, 'approve_withdrawal', null, { withdrawalId, ...out });
      res.json({ ok: true, status: 'sent', ...out });
    } catch (e) {
      if (e.code) return bad(res, 400, e.code);
      console.error('approve-withdrawal error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.post('/reject-withdrawal', needOwner, async (req, res) => {
    const withdrawalId = parseInt(req.body.withdrawalId, 10);
    if (!withdrawalId) return bad(res, 400, 'withdrawal_required');
    const w = await pool.query('SELECT * FROM withdrawals WHERE id = $1', [withdrawalId]);
    if (!w.rows.length) return bad(res, 400, 'withdrawal_not_found');
    if (w.rows[0].status !== 'pending') return bad(res, 400, 'already_decided');
    // A rejection is an audit event too: the member sees it in their
    // notifications feed (derived from the ledger).
    await withTx(async (c) => {
      await c.query("UPDATE withdrawals SET status = 'rejected', decided_at = now() WHERE id = $1", [withdrawalId]);
      const acc = await c.query('SELECT cash_xp FROM accounts WHERE id = $1', [w.rows[0].account_id]);
      await ledger(c, w.rows[0].account_id, 'withdrawal_rejected', 0, 'cash',
        acc.rows.length ? num(acc.rows[0].cash_xp) : 0,
        'Withdrawal of ' + num(w.rows[0].amount_xp) + ' XP was rejected', 'withdrawal', withdrawalId);
    });
    await ownerAction(pool, 'reject_withdrawal', w.rows[0].account_id, { withdrawalId });
    res.json({ ok: true, status: 'rejected' });
  });

  r.post('/suspend', needOwner, async (req, res) => {
    const accountId = parseInt(req.body.accountId, 10);
    const suspend = req.body.suspend !== false;
    if (!accountId) return bad(res, 400, 'account_required');
    await pool.query("UPDATE accounts SET status = $1 WHERE id = $2", [suspend ? 'suspended' : 'active', accountId]);
    await ownerAction(pool, suspend ? 'suspend' : 'unsuspend', accountId, {});
    res.json({ ok: true, status: suspend ? 'suspended' : 'active' });
  });

  r.post('/clawback', needOwner, async (req, res) => {
    const amount = Math.floor(num(req.body.amount));
    const wallet = req.body.wallet === 'cash' ? 'cash' : 'atm';
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!amount || amount < 1 || !email) return bad(res, 400, 'invalid_input');
    try {
      const out = await withTx(async (c) => {
        const acc = await c.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [email]);
        if (!acc.rows.length) throw Object.assign(new Error('account_not_found'), { code: 'account_not_found' });
        const a = acc.rows[0];
        const col = wallet === 'cash' ? 'cash_xp' : 'atm_xp';
        if (num(a[col]) < amount) throw Object.assign(new Error('insufficient_balance'), { code: 'insufficient_balance' });
        const after = round2(num(a[col]) - amount);
        await c.query(`UPDATE accounts SET ${col} = $1 WHERE id = $2`, [after, a.id]);
        await ledger(c, a.id, 'clawback', -amount, wallet, after, 'XP removed', 'owner', null);
        // Taken-back XP returns to the house ATM (fixed supply — it must
        // not vanish). When the target IS the house account the two legs
        // net to zero.
        const root = await getRootAccount(c);
        if (root.rows.length) {
          const rootAfter = round2(num(root.rows[0].atm_xp) + amount);
          await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
        }
        return { balanceAfter: after };
      });
      await ownerAction(pool, 'clawback', null, { email, amount, wallet });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code) return bad(res, 400, e.code);
      console.error('clawback error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Mark a 15-referral milestone as paid: investment back (all approved
  // token purchases, in XP) + an extra bonus the owner sets. The account
  // life then ends (status 'ended') — a new account must be bought to
  // earn referral profit again.
  r.post('/mark-milestone-paid', needOwner, async (req, res) => {
    const milestoneId = parseInt(req.body.milestoneId, 10);
    const bonusXp = Math.floor(num(req.body.bonusXp));
    if (!milestoneId) return bad(res, 400, 'milestone_required');
    try {
      const out = await withTx(async (c) => {
        const m = await c.query('SELECT * FROM milestone_payouts WHERE id = $1', [milestoneId]);
        if (!m.rows.length) throw Object.assign(new Error('milestone_not_found'), { code: 'milestone_not_found' });
        const ms = m.rows[0];
        if (ms.status === 'paid') throw Object.assign(new Error('already_paid'), { code: 'already_paid' });
        const inv = await c.query(
          "SELECT COALESCE(SUM(amount_xp),0) AS s FROM token_purchases WHERE account_id = $1 AND status = 'approved'",
          [ms.account_id]
        );
        const investmentBack = round2(num(inv.rows[0].s));
        const total = round2(investmentBack + Math.max(0, bonusXp || 0));
        const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [ms.account_id]);
        const a = acc.rows[0];
        // House-funded (fixed supply): the investment back + bonus comes
        // out of the house ATM. Fails when the house cannot cover it.
        const root = await getRootAccount(c);
        if (!root.rows.length || num(root.rows[0].atm_xp) < total) {
          throw Object.assign(new Error('house_insufficient'), { code: 'house_insufficient' });
        }
        const rootAfter = round2(num(root.rows[0].atm_xp) - total);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
        const cashAfter = round2(num(a.cash_xp) + total);
        await c.query('UPDATE accounts SET cash_xp = $1, status = \'ended\' WHERE id = $2', [cashAfter, a.id]);
        await c.query(
          "UPDATE milestone_payouts SET status = 'paid', bonus_xp = $1, investment_back_xp = $2, paid_at = now() WHERE id = $3",
          [Math.max(0, bonusXp || 0), investmentBack, milestoneId]
        );
        await ledger(c, a.id, 'milestone_payout', total, 'cash', cashAfter, '15-referral milestone: investment back + bonus', 'milestone', milestoneId);
        return { investmentBackXp: investmentBack, bonusXp: Math.max(0, bonusXp || 0), total, cashAfter };
      });
      await ownerAction(pool, 'mark_milestone_paid', null, { milestoneId, ...out });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code) return bad(res, 400, e.code);
      console.error('milestone error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Unblock an account and/or an IP blocked after 5 wrong PIN tries.
  // Unblocking by email also clears the IP block recorded on that account
  // (the device the owner just verified).
  r.post('/unblock', needOwner, async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const ip = String(req.body.ip || '').trim();
    if (email) {
      const acc = await pool.query('SELECT last_ip FROM accounts WHERE LOWER(email) = $1', [email]);
      await pool.query("UPDATE accounts SET failed_pin_attempts = 0, status = 'active' WHERE LOWER(email) = $1 AND status = 'blocked'", [email]);
      if (acc.rows.length && acc.rows[0].last_ip) {
        await pool.query('DELETE FROM ip_blocks WHERE ip = $1', [acc.rows[0].last_ip]);
      }
    }
    if (ip) {
      await pool.query('DELETE FROM ip_blocks WHERE ip = $1', [ip]);
    }
    await ownerAction(pool, 'unblock', null, { email, ip });
    res.json({ ok: true });
  });

  // Fallback: verify an account immediately (e.g. the member's phone still
  // shows "not verified" after the code step).
  r.post('/verify-now', needOwner, async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email) return bad(res, 400, 'email_required');
    const acc = await pool.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [email]);
    if (!acc.rows.length) return bad(res, 400, 'account_not_found');
    await pool.query("UPDATE accounts SET verified = TRUE, verified_at = now() WHERE id = $1", [acc.rows[0].id]);
    await ownerAction(pool, 'verify_now', acc.rows[0].id, { email });
    res.json({ ok: true, verified: true });
  });

  // Owner-only member PIN reset (the member forgot their PIN — there is
  // no self-serve reset, and /api/change-pin still needs the current
  // PIN). The owner sets a new 4–8 digit PIN; the member logs in with
  // it. Sets pin_changed_at so the 24h withdrawal lock applies, clears
  // any PIN-failure block, and clears the IP block recorded on that
  // account (same as /unblock) so the member can log in again from
  // their device. Returns {ok:true} only — the PIN is never returned.
  r.post('/reset-pin', needOwner, async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const newPin = String(req.body.newPin || '');
    if (!email) return bad(res, 400, 'email_required');
    if (!/^\d{4,8}$/.test(newPin)) return bad(res, 400, 'pin_invalid');
    try {
      const acc = await pool.query('SELECT id, last_ip FROM accounts WHERE LOWER(email) = $1', [email]);
      if (!acc.rows.length) return bad(res, 404, 'account_not_found');
      const pinHash = await auth.hashPin(newPin);
      await pool.query(
        "UPDATE accounts SET pin_hash = $1, pin_changed_at = now(), failed_pin_attempts = 0, status = 'active' WHERE id = $2",
        [pinHash, acc.rows[0].id]
      );
      if (acc.rows[0].last_ip) {
        await pool.query('DELETE FROM ip_blocks WHERE ip = $1', [acc.rows[0].last_ip]);
      }
      await ownerAction(pool, 'reset_pin', acc.rows[0].id, { email });
      res.json({ ok: true });
    } catch (e) {
      console.error('reset-pin error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- full admin authority: view any account + transfer from any account ----------
  // Only the owner (root) account can call these — needOwner enforces it
  // server-side; a member session gets 403 owner_forbidden, never the
  // data. The member's PIN is NEVER needed for either action: viewing is
  // read-only, and a transfer is authenticated ONLY by the OWNER PIN,
  // re-verified here server-side (the owner session alone is not enough
  // — the PIN field in the transfer form must match ADMIN_PIN).
  // Every view and every transfer is audit-logged (owner_actions), and a
  // transfer writes ledger entries on BOTH accounts. INVISIBILITY: the
  // member-facing ledger entries are NEUTRAL (same kinds/notes as an
  // ordinary member transfer) — the member never learns the owner moved
  // their XP. The full detail lives ONLY in the owner audit log (see
  // README: "Audit vs invisibility"). Member money rules
  // (verified-only) are untouched — those gates apply to member actions
  // only, never to the owner.
  // Shared loader for the full account detail (view + referral lookup).
  // Returns null when the account does not exist.
  async function loadAccountDetail(accountId) {
    const acc = await pool.query(
      `SELECT id, name, email, phone, referral_code, referred_by_id, verified, status,
              atm_xp, cash_xp, game_xp, gold_grams, fee_unlocked, milestone_reached, created_at
       FROM accounts WHERE id = $1`,
      [accountId]
    );
    if (!acc.rows.length) return null;
    const a = acc.rows[0];
    const [positions, led, refs, wallets] = await Promise.all([
      pool.query(
        `SELECT id, market, direction, margin_xp, margin_usdt, leverage, margin_mode,
                entry_price_pkr, entry_price_usdt, tp_price_pkr, tp_price_usdt,
                sl_price_pkr, sl_price_usdt, status, opened_at, closed_at, close_reason, pnl_xp
         FROM positions WHERE account_id = $1 ORDER BY opened_at DESC LIMIT 20`,
        [accountId]
      ),
      pool.query(
        `SELECT id, kind, amount, wallet, balance_after, note, created_at
         FROM token_ledger WHERE account_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [accountId]
      ),
      pool.query(
        `SELECT id, name, email, verified, created_at FROM accounts
         WHERE referred_by_id = $1 ORDER BY created_at ASC`,
        [accountId]
      ),
      pool.query(
        `SELECT id, method, number, verified, created_at FROM payout_accounts
         WHERE account_id = $1 ORDER BY created_at DESC`,
        [accountId]
      ),
    ]);
    const verifiedCount = refs.rows.filter((x) => x.verified).length;
    return {
      account: a,
      positions: positions.rows,
      ledger: led.rows,
      referrals: { verifiedCount, total: refs.rows.length, list: refs.rows },
      payoutAccounts: wallets.rows,
    };
  }

  r.get('/account/:id', needOwner, async (req, res) => {
    const accountId = parseInt(req.params.id, 10);
    if (!accountId) return bad(res, 400, 'account_required');
    try {
      const detail = await loadAccountDetail(accountId);
      if (!detail) return bad(res, 404, 'account_not_found');
      await ownerAction(pool, 'view_account', accountId, { email: detail.account.email });
      res.json({ ok: true, ...detail });
    } catch (e) {
      console.error('owner view-account error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Open a member account by REFERRAL CODE (number) only — the lookup
  // the owner asked for. The lookup lives only inside the Owner Panel
  // (behind the owner PIN, inside the owner's own logged-in account);
  // there is no public lookup anywhere. Same owner-session gate as the
  // View buttons, same audit log entry.
  r.get('/account-by-code/:code', needOwner, async (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!code) return bad(res, 400, 'referral_required');
    try {
      const found = await pool.query('SELECT id FROM accounts WHERE referral_code = $1', [code]);
      if (!found.rows.length) return bad(res, 404, 'account_not_found');
      const detail = await loadAccountDetail(found.rows[0].id);
      if (!detail) return bad(res, 404, 'account_not_found');
      await ownerAction(pool, 'view_account', detail.account.id, { email: detail.account.email, byReferralCode: code });
      res.json({ ok: true, ...detail });
    } catch (e) {
      console.error('owner account-by-code error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Delete a member account (owner order 2026-12-06). Owner PIN session
  // only. The root account (EXP-6CV2E3) can NEVER be deleted. Before
  // deleting: open positions are closed at the current price — the
  // member's Game balance receives margin + P/L with the house as
  // counterparty (exactly like a manual close, loss capped at the
  // backing like a liquidation) — then the account's full ATM + Cash +
  // Game balance returns to the house (root) ATM. The fixed 10,000
  // supply never changes (the close + the transfer are both pure
  // transfers). Sessions are invalidated (ON DELETE CASCADE);
  // referred accounts stay intact (referred_by_id ON DELETE SET NULL);
  // the freed email may be registered again. Audit-logged in
  // owner_actions. The deleted account simply stops existing — login
  // fails; nothing member-facing mentions the delete.
  r.post('/delete-account', needOwner, async (req, res) => {
    const accountId = parseInt(req.body.accountId, 10);
    if (!accountId) return bad(res, 400, 'account_id_invalid');
    try {
      const xp = await getXpPrice(pool);
      const btc = await getBtcUsd(pool);
      const gold = await getGoldUsd(pool);
      const out = await withTx(async (c) => {
        const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [accountId]);
        if (!acc.rows.length) {
          const e = new Error('account_not_found'); e.code = 'account_not_found'; throw e;
        }
        const a = acc.rows[0];
        if (a.referral_code === 'EXP-6CV2E3') {
          const e = new Error('root_delete_forbidden'); e.code = 'root_delete_forbidden'; throw e;
        }
        const root = await getRootAccount(c);
        if (!root.rows.length) {
          const e = new Error('house_not_found'); e.code = 'house_not_found'; throw e;
        }
        const rootId = root.rows[0].id;
        let houseAtm = num(root.rows[0].atm_xp);
        let gameAfter = num(a.game_xp);
        const open = await c.query(
          "SELECT * FROM positions WHERE account_id = $1 AND status = 'open' ORDER BY opened_at ASC",
          [accountId]
        );
        let closedCount = 0;
        for (const pos of open.rows) {
          const market = pos.market || 'xp';
          const marginXp = num(pos.margin_xp);
          let pnlXp = 0;
          if (market === 'btc' || market === 'gold') {
            const current = market === 'btc' ? btc.btcUsd : gold.goldUsd;
            const xpUsdt = xp.xpUsdt;
            if (current && xpUsdt) {
              const marginUsdt = num(pos.margin_usdt);
              const entry = num(pos.entry_price_usdt);
              const notionalUsdt = marginUsdt * pos.leverage;
              const move = (current - entry) / entry;
              const signedMove = pos.direction === 'long' ? move : -move;
              pnlXp = round2(round2(signedMove * notionalUsdt) / xpUsdt);
            }
          } else {
            const current = xp.xpPkr;
            if (current) {
              const entry = num(pos.entry_price_pkr);
              const notionalPkr = marginXp * entry * pos.leverage;
              const move = (current - entry) / entry;
              const signedMove = pos.direction === 'long' ? move : -move;
              pnlXp = round2(round2(signedMove * notionalPkr) / current);
            }
          }
          // Cap a loss at the backing (isolated: margin; cross: margin
          // + Game balance) — the same rule as a liquidation.
          const maxLoss = pos.margin_mode === 'cross'
            ? round2(marginXp + gameAfter)
            : marginXp;
          if (pnlXp < -maxLoss) pnlXp = -maxLoss;
          // No house-insufficiency failure here: a win is paid to the
          // member and immediately returns to the house with the rest
          // of the balances, so the net house change is never negative.
          const creditXp = round2(marginXp + pnlXp);
          gameAfter = round2(gameAfter + creditXp);
          houseAtm = round2(houseAtm - pnlXp);
          if (pnlXp !== 0) {
            const marketLabel = market === 'btc' ? 'BTC ' : market === 'gold' ? 'Gold ' : '';
            await ledger(c, rootId, 'house_settlement', -pnlXp, 'atm', houseAtm,
              'Trade settlement: ' + marketLabel + pos.direction.toUpperCase() + ' ' + pos.leverage + 'x (deleted) — ' + a.name, 'position', pos.id);
          }
          await c.query(
            "UPDATE positions SET status = 'closed', closed_at = now(), close_reason = 'deleted', pnl_xp = $1 WHERE id = $2",
            [pnlXp, pos.id]
          );
          closedCount++;
        }
        // Return the full ATM + Cash + Game balance to the house ATM.
        const returned = round2(num(a.atm_xp) + num(a.cash_xp) + gameAfter);
        houseAtm = round2(houseAtm + returned);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [houseAtm, rootId]);
        await ledger(c, rootId, 'account_deleted', returned, 'atm', houseAtm,
          'Deleted account balances returned: ' + a.name + ' (' + a.email + ') — ATM + Cash + Game + closed positions', 'account', accountId);
        // Audit-log BEFORE the delete (owner_actions.target_account_id
        // is ON DELETE SET NULL, so the link would be lost after it).
        await ownerAction(c, 'delete_account', accountId, {
          name: a.name, email: a.email, referralCode: a.referral_code,
          atmReturned: num(a.atm_xp), cashReturned: num(a.cash_xp),
          gameReturned: gameAfter, positionsClosed: closedCount,
          totalReturned: returned,
        });
        await c.query('DELETE FROM accounts WHERE id = $1', [accountId]);
        return { name: a.name, email: a.email, referralCode: a.referral_code, positionsClosed: closedCount, totalReturned: returned, houseAtmAfter: houseAtm };
      });
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e.code === 'account_not_found') return bad(res, 404, 'account_not_found');
      if (e.code === 'root_delete_forbidden') return bad(res, 400, 'root_delete_forbidden');
      if (e.code === 'house_not_found') return bad(res, 500, 'server_error');
      console.error('owner delete-account error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Fixed-supply readout (owner order 2026-12-06): total supply is
  // FIXED at 10,000 XP = every account's ATM + Cash + Game balance +
  // open position margins. circulating = what members hold (ATM + Cash
  // + Game + open margins); the house holds the rest (houseAtm +
  // houseCash + houseGame).
  // warning is set whenever the actual total drifts from 10,000 — it
  // must not, because every movement is a transfer (see README).
  r.get('/supply', needOwner, async (req, res) => {
    try {
      const root = await getRootAccount(pool);
      const totals = await pool.query(
        `SELECT COALESCE(SUM(atm_xp),0) AS atm, COALESCE(SUM(cash_xp),0) AS cash,
                COALESCE(SUM(game_xp),0) AS game,
                (SELECT COALESCE(SUM(margin_xp),0) FROM positions WHERE status = 'open') AS margins
         FROM accounts`
      );
      const t = totals.rows[0];
      const actual = round2(num(t.atm) + num(t.cash) + num(t.game) + num(t.margins));
      const houseAtm = root.rows.length ? num(root.rows[0].atm_xp) : 0;
      const houseCash = root.rows.length ? num(root.rows[0].cash_xp) : 0;
      const houseGame = root.rows.length ? num(root.rows[0].game_xp) : 0;
      // membersTotal = members' ATM + Cash + Game only (open margins are
      // counted separately, then added into circulating).
      const membersTotal = round2(num(t.atm) + num(t.cash) + num(t.game) - houseAtm - houseCash - houseGame);
      const openMargins = num(t.margins);
      const overage = await pool.query("SELECT value FROM owner_settings WHERE key = 'supply_overage'");
      res.json({
        ok: true,
        totalSupply: 10000,
        actual,
        houseAtm,
        houseCash,
        houseGame,
        gameTotal: num(t.game),
        membersTotal,
        circulating: round2(membersTotal + openMargins),
        openMargins,
        warning: actual !== 10000
          ? 'Total XP is ' + actual + ', not 10,000' + (overage.rows.length ? ' (overage recorded: ' + overage.rows[0].value + ')' : ' — the house needs a top-up on the next boot')
          : null,
      });
    } catch (e) {
      console.error('supply error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Transfer XP from ANY member's ATM to ANY other account's ATM, as the
  // owner. Authenticated ONLY by the owner PIN (re-verified here against
  // ADMIN_PIN); the member's PIN is never asked for and never needed.
  r.post('/transfer', needOwner, async (req, res) => {
    const fromEmail = String(req.body.fromEmail || '').trim().toLowerCase();
    const toEmail = String(req.body.toEmail || '').trim().toLowerCase();
    const amount = Math.floor(num(req.body.amount));
    const note = String(req.body.note || '').slice(0, 200);
    const pin = String(req.body.pin || '');
    if (!fromEmail || !toEmail) return bad(res, 400, 'email_required');
    if (!amount || amount < 1) return bad(res, 400, 'min_1_xp');
    if (fromEmail === toEmail) return bad(res, 400, 'same_account');
    // The owner PIN must be entered on the transfer form and must match
    // ADMIN_PIN — a transfer is never allowed on the owner session alone.
    if (!auth.ownerPinConfigured()) return bad(res, 503, 'owner_pin_not_set');
    const okPin = await auth.verifyPin(pin, auth.getOwnerPinHash());
    if (!okPin) return bad(res, 401, 'owner_pin_invalid');
    try {
      const out = await withTx(async (c) => {
        const from = await c.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [fromEmail]);
        if (!from.rows.length) throw Object.assign(new Error('account_not_found'), { code: 'account_not_found' });
        const to = await c.query('SELECT * FROM accounts WHERE LOWER(email) = $1', [toEmail]);
        if (!to.rows.length) throw Object.assign(new Error('account_not_found'), { code: 'account_not_found' });
        const f = from.rows[0], t = to.rows[0];
        if (f.status !== 'active' || t.status !== 'active') throw Object.assign(new Error('account_not_active'), { code: 'account_not_active' });
        if (num(f.atm_xp) < amount) throw Object.assign(new Error('insufficient_balance'), { code: 'insufficient_balance' });
        const fromAfter = round2(num(f.atm_xp) - amount);
        const toAfter = round2(num(t.atm_xp) + amount);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [fromAfter, f.id]);
        await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [toAfter, t.id]);
        // INVISIBILITY: the member-facing ledger entries use NEUTRAL
        // wording — the same kinds/notes as an ordinary member transfer
        // ('transfer_out' / 'transfer_in'). The member's balance still
        // reconciles, but nothing reveals the transfer was made by the
        // owner. The FULL detail (who acted, from/to, amount, note)
        // lives only in the owner audit log (owner_actions) below.
        await ledger(c, f.id, 'transfer_out', -amount, 'atm', fromAfter,
          'Transfer: sent ' + amount + ' XP to ' + t.name + (note ? ' — ' + note : ''), 'owner', null);
        await ledger(c, t.id, 'transfer_in', amount, 'atm', toAfter,
          'Transfer: received ' + amount + ' XP from ' + f.name + (note ? ' — ' + note : ''), 'owner', null);
        return { fromId: f.id, toId: t.id, fromAtmAfter: fromAfter, toAtmAfter: toAfter };
      });
      await ownerAction(pool, 'admin_transfer', out.fromId, { fromEmail, toEmail, amount, note });
      res.json({ ok: true, fromEmail, toEmail, amount, ...out });
    } catch (e) {
      if (e.code) return bad(res, 400, e.code);
      console.error('owner transfer error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- PKR -> USDT conversion tracker ----------
  // Members pay the owner in PKR (JazzCash / Easypaisa / bank) when they
  // buy XP. The owner converts that PKR to USDT on Binance/Bitget P2P
  // himself — there is no automatic route (Binance has no official P2P
  // buy API; Bitget's P2P API is for verified merchants only) — and
  // records each conversion here, so the books show how much PKR came
  // in and how much USDT went out, at which rate, on which exchange.
  r.post('/pkr-usdt', needOwner, async (req, res) => {
    const pkrAmount = round2(num(req.body.pkrAmount));
    const usdtAmount = round2(num(req.body.usdtAmount));
    const rate = round2(num(req.body.rate));
    const exchange = String(req.body.exchange || '').toLowerCase();
    const reference = String(req.body.reference || '').slice(0, 200);
    if (!pkrAmount || pkrAmount <= 0) return bad(res, 400, 'pkr_amount_invalid');
    if (!usdtAmount || usdtAmount <= 0) return bad(res, 400, 'usdt_amount_invalid');
    if (!rate || rate <= 0) return bad(res, 400, 'rate_invalid');
    if (!['binance', 'bitget'].includes(exchange)) return bad(res, 400, 'exchange_invalid');
    try {
      const ins = await pool.query(
        `INSERT INTO pkr_usdt_conversions (pkr_amount, usdt_amount, rate_pkr_per_usdt, exchange, reference)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [pkrAmount, usdtAmount, rate, exchange, reference]
      );
      await ownerAction(pool, 'pkr_usdt', null, { pkrAmount, usdtAmount, rate, exchange, reference });
      res.json({ ok: true, id: ins.rows[0].id });
    } catch (e) {
      console.error('pkr-usdt error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  r.get('/pkr-usdt', needOwner, async (req, res) => {
    try {
      const rows = await pool.query(
        'SELECT * FROM pkr_usdt_conversions ORDER BY created_at DESC, id DESC LIMIT 50'
      );
      res.json({ ok: true, conversions: rows.rows });
    } catch (e) {
      console.error('pkr-usdt list error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- Owner wallets (Binance + Bitget USDT deposit addresses) --
  // The owner's own deposit addresses, saved once and reused by the
  // PKR -> USDT tracker (the conversion form shows the destination
  // wallet for the picked exchange). OWNER ONLY: these addresses must
  // never appear in any public endpoint or public HTML. No address is
  // ever hardcoded — the owner pastes each one in the panel.
  // Address validation: EVM-style 0x + 40 hex chars, or TRON-style
  // 'T' + 33 base58 chars (accepted for future use, not required).
  const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
  const TRON_ADDR = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
  const WALLET_KEYS = ['bitget_address', 'binance_address', 'bitget_network', 'binance_network'];
  const WALLET_FIELDS = {
    bitgetAddress: 'bitget_address',
    binanceAddress: 'binance_address',
    bitgetNetwork: 'bitget_network',
    binanceNetwork: 'binance_network',
  };
  async function readWallets() {
    const rows = await pool.query(
      "SELECT key, value FROM owner_settings WHERE key IN ('bitget_address','binance_address','bitget_network','binance_network')"
    );
    const w = { bitgetAddress: null, binanceAddress: null, bitgetNetwork: null, binanceNetwork: null };
    for (const r of rows.rows) {
      if (r.key === 'bitget_address') w.bitgetAddress = r.value;
      if (r.key === 'binance_address') w.binanceAddress = r.value;
      if (r.key === 'bitget_network') w.bitgetNetwork = r.value;
      if (r.key === 'binance_network') w.binanceNetwork = r.value;
    }
    return w;
  }
  function validWalletAddress(addr) {
    return EVM_ADDR.test(addr) || TRON_ADDR.test(addr);
  }

  r.get('/wallets', needOwner, async (req, res) => {
    try {
      res.json({ ok: true, wallets: await readWallets() });
    } catch (e) {
      console.error('wallets read error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Save: only the fields present in the body are touched. A provided
  // address is validated first (whole request rejected on a bad one);
  // an empty string clears that field; an absent field is left alone.
  r.post('/wallets', needOwner, async (req, res) => {
    const body = req.body || {};
    const updates = [];
    for (const [field, key] of Object.entries(WALLET_FIELDS)) {
      if (!(field in body)) continue;
      const v = String(body[field] ?? '').trim();
      if (v === '') { updates.push({ key, value: null }); continue; }
      if (key.endsWith('_address') && !validWalletAddress(v)) {
        return bad(res, 400, 'address_invalid', { field });
      }
      updates.push({ key, value: v.slice(0, 100) });
    }
    try {
      for (const u of updates) {
        if (u.value === null) {
          await pool.query('DELETE FROM owner_settings WHERE key = $1', [u.key]);
        } else {
          await pool.query(
            `INSERT INTO owner_settings (key, value) VALUES ($1,$2)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
            [u.key, u.value]
          );
        }
      }
      await ownerAction(pool, 'wallets_saved', null, { fields: updates.map((u) => u.key) });
      res.json({ ok: true, wallets: await readWallets() });
    } catch (e) {
      console.error('wallets save error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // ---------- Profit distribution (percentage profit to members) ----------
  // The owner trades and pays members a percentage profit from his own
  // trading. Members see only the credit ("Profit share") and the
  // period/note — never the trading behind it. This is an
  // owner-controlled credit: the site cannot verify the owner's trading
  // profit, so the owner must only distribute real gains (see README).
  // basis 'balance' = each verified member's current total XP (ATM +
  // Cash); basis 'investment' = each verified member's total approved
  // token purchases in XP. Profit per member = basis * percentage / 100,
  // rounded to 2 decimals; members with a zero basis (or a zero rounded
  // profit) are skipped. Only verified, active accounts receive profit.
  function parseProfitInput(req) {
    const body = req.body || {}; // GET requests have no body
    const percentage = num(body.percentage ?? req.query.percentage);
    const basis = String(body.basis ?? req.query.basis ?? 'balance');
    if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) return { error: 'percentage_invalid' };
    if (!['balance', 'investment'].includes(basis)) return { error: 'basis_invalid' };
    return { percentage, basis };
  }

  async function profitTargets(pool, percentage, basis) {
    const rows = await pool.query(
      `SELECT a.id, a.name, a.email, a.atm_xp, a.cash_xp,
              COALESCE(SUM(p.amount_xp), 0) AS invested
       FROM accounts a
       LEFT JOIN token_purchases p ON p.account_id = a.id AND p.status = 'approved'
       WHERE a.verified = TRUE AND a.status = 'active'
       GROUP BY a.id, a.name, a.email, a.atm_xp, a.cash_xp
       ORDER BY a.id ASC`
    );
    const members = [];
    let totalXp = 0;
    for (const a of rows.rows) {
      const base = basis === 'investment' ? num(a.invested) : round2(num(a.atm_xp) + num(a.cash_xp));
      if (base <= 0) continue;
      const profit = round2((base * percentage) / 100);
      if (profit <= 0) continue;
      members.push({ id: a.id, name: a.name, email: a.email, basis: base, profit });
      totalXp = round2(totalXp + profit);
    }
    return { members, count: members.length, totalXp };
  }

  // Preview: "This will pay X XP to N members" — before confirming.
  r.get('/profit-preview', needOwner, async (req, res) => {
    const parsed = parseProfitInput(req);
    if (parsed.error) return bad(res, 400, parsed.error);
    try {
      const t = await profitTargets(pool, parsed.percentage, parsed.basis);
      res.json({ ok: true, count: t.count, totalXp: t.totalXp });
    } catch (e) {
      console.error('profit-preview error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  // Distribute: each member's credit is its own DB transaction, so one
  // member failing never blocks the rest. The basis is re-read inside
  // each transaction, so the credit uses a fresh balance. Credits go to
  // the member's Cash with a ledger entry kind 'profit_share' naming the
  // period/note — the member's activity shows "Profit +X XP" and nothing
  // about the trading behind it.
  // HOUSE-FUNDED (fixed supply 10,000 — no minting): every credit comes
  // out of the house ATM. The run is refused up front when the house
  // cannot cover the previewed total; a member is skipped if the house
  // runs out mid-run.
  r.post('/distribute-profit', needOwner, async (req, res) => {
    const parsed = parseProfitInput(req);
    if (parsed.error) return bad(res, 400, parsed.error);
    const note = String(req.body.note || '').trim().slice(0, 200);
    try {
      const targets = await profitTargets(pool, parsed.percentage, parsed.basis);
      const rootPre = await getRootAccount(pool);
      if (!rootPre.rows.length || num(rootPre.rows[0].atm_xp) < targets.totalXp) {
        return bad(res, 400, 'house_insufficient', { totalXp: targets.totalXp });
      }
      let distributedCount = 0;
      let totalXp = 0;
      for (const m of targets.members) {
        try {
          const credited = await withTx(async (c) => {
            const acc = await c.query('SELECT * FROM accounts WHERE id = $1', [m.id]);
            if (!acc.rows.length) return 0;
            const a = acc.rows[0];
            if (!a.verified || a.status !== 'active') return 0;
            let base;
            if (parsed.basis === 'investment') {
              const inv = await c.query(
                "SELECT COALESCE(SUM(amount_xp),0) AS s FROM token_purchases WHERE account_id = $1 AND status = 'approved'",
                [a.id]
              );
              base = num(inv.rows[0].s);
            } else {
              base = round2(num(a.atm_xp) + num(a.cash_xp));
            }
            if (base <= 0) return 0;
            const profit = round2((base * parsed.percentage) / 100);
            if (profit <= 0) return 0;
            const root = await getRootAccount(c);
            if (!root.rows.length || num(root.rows[0].atm_xp) < profit) return 0;
            const rootAfter = round2(num(root.rows[0].atm_xp) - profit);
            await c.query('UPDATE accounts SET atm_xp = $1 WHERE id = $2', [rootAfter, root.rows[0].id]);
            const cashAfter = round2(num(a.cash_xp) + profit);
            await c.query('UPDATE accounts SET cash_xp = $1 WHERE id = $2', [cashAfter, a.id]);
            const label = note ? 'Profit share (' + note + ')' : 'Profit share';
            await ledger(c, a.id, 'profit_share', profit, 'cash', cashAfter, label, 'profit', null);
            return profit;
          });
          if (credited > 0) {
            distributedCount += 1;
            totalXp = round2(totalXp + credited);
          }
        } catch (e) {
          console.error('distribute-profit member failed', m.id, e.message);
        }
      }
      await ownerAction(pool, 'distribute_profit', null, {
        percentage: parsed.percentage, basis: parsed.basis, note, distributedCount, totalXp,
      });
      res.json({ ok: true, distributedCount, totalXp });
    } catch (e) {
      console.error('distribute-profit error', e.message);
      res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  return r;
}

module.exports = router;
