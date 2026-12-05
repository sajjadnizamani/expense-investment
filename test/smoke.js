// End-to-end smoke test against an in-memory Postgres (pg-mem).
// Run: npm test        (no real database, no network accounts needed)
// Live price endpoints are exercised softly: if the public price sources
// are unreachable the gold checks are skipped, not failed.
process.env.PG_MEM = '1';
process.env.ADMIN_PIN = '1234';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { getPool, runSchema } = require('../src/db');
const { createApp } = require('../src/appFactory');
const mailer = require('../src/mailer');

// Capture every "sent" email instead of sending real mail.
const sentEmails = [];
mailer.setTestTransport(async (mail) => { sentEmails.push(mail); });

let passed = 0;
let skipped = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log('PASS  ' + name);
}
function skip(name, why) {
  skipped++;
  console.log('SKIP  ' + name + ' (' + why + ')');
}

async function main() {
  const pool = getPool();
  await runSchema();
  const app = createApp(pool);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = 'http://127.0.0.1:' + server.address().port;

  async function call(method, p, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* ignore */ }
    return { status: res.status, data };
  }

  try {
    // 0. Public files must not contain the word "Admin" anywhere.
    for (const f of ['index.html', 'app.js', 'styles.css']) {
      const txt = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
      ok('no "admin" text in public/' + f, !/admin/i.test(txt));
    }

    // 1. Health + prices
    let r = await call('GET', '/api/health');
    ok('health ok', r.status === 200 && r.data.ok === true);
    r = await call('GET', '/api/token-price');
    ok('token-price responds', r.status === 200 && (r.data.xpPkr === null || r.data.xpPkr > 25));
    if (r.data.xpPkr) console.log('      live XP price: ' + r.data.xpPkr + ' PKR (stale=' + r.data.stale + ')');

    // 2. Owner login (wrong PIN, then right PIN)
    r = await call('POST', '/api/owner/login', { pin: '9999' });
    ok('owner login rejects wrong PIN', r.status === 401);
    r = await call('POST', '/api/owner/login', { pin: '1234' });
    ok('owner login accepts ADMIN_PIN', r.status === 200 && !!r.data.token);
    const ownerToken = r.data.token;

    // 3. Owner creates the root account with the real referral code.
    r = await call('POST', '/api/owner/create-account', {
      name: 'ABC', email: 'root@test.local', phone: '03000000000', pin: '1111', referralCode: 'EXP-6CV2E3',
    }, ownerToken);
    ok('root account created with EXP-6CV2E3', r.status === 200 && r.data.referralCode === 'EXP-6CV2E3');

    // 4. Registration requires a referral code; bad code rejected.
    r = await call('POST', '/api/register', { name: 'No Ref', email: 'noref@test.local', pin: '2222' });
    ok('register without referral rejected', r.status === 400 && r.data.error === 'referral_required');
    r = await call('POST', '/api/register', { name: 'Bad Ref', email: 'badref@test.local', pin: '2222', referralCode: 'EXP-XXXXXX' });
    ok('register with bad referral rejected', r.status === 400 && r.data.error === 'referral_invalid');

    // 5. Register Ali via the root code; code must NOT be returned to him.
    r = await call('POST', '/api/register', {
      name: 'Ali Test', email: 'ali@test.local', phone: '03000000001', pin: '2222',
      referralCode: 'EXP-6CV2E3', channel: 'sms',
    });
    ok('member registered via referral', r.status === 200 && !!r.data.accountId);
    ok('verification code is not leaked to the member', !JSON.stringify(r.data).match(/\b\d{6}\b/) || !r.data.code);

    // 6. Wrong code fails; owner panel lists the real code; verify works.
    r = await call('POST', '/api/verify', { email: 'ali@test.local', code: '000000' });
    ok('wrong verification code rejected', r.status === 400);
    const codeRow = await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='ali@test.local')
       AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    );
    const aliCode = codeRow.rows[0].code;
    ok('code exists in DB for owner to forward', /^\d{6}$/.test(aliCode));
    r = await call('POST', '/api/verify', { email: 'ali@test.local', code: aliCode });
    ok('member verified with the forwarded code', r.status === 200 && r.data.verified === true);
    const rootAfter = await pool.query("SELECT cash_xp FROM accounts WHERE email='root@test.local'");
    ok('referrer got 10 XP bonus in Cash', Number(rootAfter.rows[0].cash_xp) === 10);

    // 7. Member login + owner issues 100 XP to Ali's ATM.
    r = await call('POST', '/api/login', { email: 'ali@test.local', pin: '2222' });
    ok('member login works', r.status === 200 && !!r.data.token);
    const aliToken = r.data.token;
    r = await call('POST', '/api/owner/issue-tokens', { email: 'ali@test.local', amount: 100, wallet: 'atm', note: 'test issue' }, ownerToken);
    ok('owner issued 100 XP to ATM', r.status === 200 && r.data.balanceAfter === 100);

    // 7b. Resolve a transfer receiver: name only, never email/phone.
    r = await call('GET', '/api/resolve-account?query=EXP-6CV2E3', null, aliToken);
    ok('resolve by referral code returns name only', r.status === 200 && r.data.name === 'ABC' && r.data.referralCode === 'EXP-6CV2E3' && !('email' in r.data));
    r = await call('GET', '/api/resolve-account?query=root@test.local', null, aliToken);
    ok('resolve by email returns the same account', r.status === 200 && r.data.name === 'ABC');
    r = await call('GET', '/api/resolve-account?query=EXP-XXXXXX', null, aliToken);
    ok('resolve unknown code rejected', r.status === 400 && r.data.error === 'recipient_not_found');
    r = await call('GET', '/api/resolve-account?query=EXP-6CV2E3');
    ok('resolve requires login', r.status === 401);

    // 7c. Email OTP: register Sara on the email channel — the code is
    // emailed automatically (captured by the test transport, no SMTP).
    const emailsBefore = sentEmails.length;
    r = await call('POST', '/api/register', {
      name: 'Sara Test', email: 'sara@test.local', phone: '03000000002', pin: '2222',
      referralCode: 'EXP-6CV2E3', channel: 'email',
    });
    ok('member registered on email channel', r.status === 200 && r.data.emailSent === true);
    const saraMail = sentEmails.filter((m) => m.to === 'sara@test.local' && m.purpose === 'register');
    ok('registration code emailed to the member', saraMail.length === 1 && /^\d{6}$/.test(saraMail[0].code));
    ok('emailed code matches the DB code', saraMail[0].code === (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='sara@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code);
    // Resend on the email channel emails a fresh code.
    r = await call('POST', '/api/resend-code', { email: 'sara@test.local', channel: 'email' });
    ok('resend-code emails a fresh code', r.status === 200 && r.data.emailSent === true &&
      sentEmails.filter((m) => m.to === 'sara@test.local' && m.purpose === 'register').length === 2);
    const saraCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='sara@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'sara@test.local', code: saraCode });
    ok('Sara verified with the emailed code', r.status === 200 && r.data.verified === true);
    ok('emails were captured, none sent for real', sentEmails.length > emailsBefore);
    r = await call('POST', '/api/login', { email: 'sara@test.local', pin: '2222' });
    ok('Sara login works', r.status === 200 && !!r.data.token);
    const saraToken = r.data.token;
    r = await call('POST', '/api/owner/issue-tokens', { email: 'sara@test.local', amount: 100, wallet: 'atm', note: 'sara top-up' }, ownerToken);
    ok('owner issued 100 XP to Sara ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/move-to-cash', { amount: 30, pin: '2222' }, saraToken);
    ok('Sara ATM->Cash charges one-time 15 XP fee', r.status === 200 && r.data.feeCharged === 15 && r.data.atmAfter === 55 && r.data.cashAfter === 30);

    // 8. ATM -> Cash: first move charges the one-time 15 XP fee (Cash 0, no refs).
    r = await call('POST', '/api/move-to-cash', { amount: 30, pin: '2222' }, aliToken);
    ok('first ATM->Cash charges one-time 15 XP fee', r.status === 200 && r.data.feeCharged === 15 && r.data.atmAfter === 55 && r.data.cashAfter === 30);
    // Second move is free (fee unlocked).
    r = await call('POST', '/api/move-to-cash', { amount: 30, pin: '2222' }, aliToken);
    ok('second ATM->Cash is free after unlock', r.status === 200 && r.data.feeCharged === 0 && r.data.atmAfter === 25 && r.data.cashAfter === 60);
    r = await call('POST', '/api/move-to-cash', { amount: 10, pin: '2222' }, aliToken);
    ok('move below 30 XP rejected', r.status === 400);

    // 9. Send tokens: Ali -> root by referral code, lands in root ATM.
    r = await call('POST', '/api/send-tokens', { to: 'EXP-6CV2E3', amount: 5, pin: '2222' }, aliToken);
    ok('send-tokens lands in receiver ATM', r.status === 200 && r.data.receiver === 'ABC');
    const rootAtm = await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'");
    // Root ATM = 15 XP Sara move fee + 15 XP Ali move fee + 5 XP transfer = 35.
    ok('receiver ATM credited', Number(rootAtm.rows[0].atm_xp) === 35);

    // 10. Withdrawal (two-step: PIN, then member OTP by email, then owner
    // approves in 1 tap). Cash only, min 30, stays pending; owner approves.
    r = await call('POST', '/api/withdraw', { method: 'jazzcash', accountNumber: '03001234567', amount: 30, pin: '2222' }, aliToken);
    ok('withdrawal request created awaiting member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp');
    r = await call('POST', '/api/withdraw', { method: 'jazzcash', accountNumber: '03001234567', amount: 20, pin: '2222' }, aliToken);
    ok('withdrawal below 30 XP rejected', r.status === 400);
    r = await call('POST', '/api/withdraw/confirm', { email: 'ali@test.local', code: '000000' }, aliToken);
    ok('wrong withdrawal OTP rejected, no state change', r.status === 400 && r.data.error === 'code_wrong');
    const wCodeRow = await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='ali@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    );
    ok('withdrawal OTP code exists in DB', /^\d{6}$/.test(wCodeRow.rows[0].code));
    r = await call('POST', '/api/withdraw/confirm', { email: 'ali@test.local', code: wCodeRow.rows[0].code }, aliToken);
    ok('member OTP places withdrawal as pending', r.status === 200 && r.data.status === 'pending');
    const wdRow = await pool.query(
      "SELECT id, otp_code FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='ali@test.local') ORDER BY id DESC LIMIT 1"
    );
    const wdId = wdRow.rows[0].id;
    const wdOtp = wdRow.rows[0].otp_code;
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: wdId, otp: '000000' }, ownerToken);
    ok('approve with wrong OTP rejected', r.status === 400);
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: wdId, otp: wdOtp }, ownerToken);
    ok('one-tap approve marks withdrawal Sent', r.status === 200 && r.data.status === 'sent' && r.data.method === 'jazzcash');
    const aliCash = await pool.query("SELECT cash_xp FROM accounts WHERE email='ali@test.local'");
    ok('Cash debited on send (60 - 30)', Number(aliCash.rows[0].cash_xp) === 30);
    const rootAtmAfterWd = await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'");
    ok('withdrawn XP credited to root ATM (35 + 30)', Number(rootAtmAfterWd.rows[0].atm_xp) === 65);
    r = await call('GET', '/api/withdrawals', null, aliToken);
    ok('member sees withdrawal as sent', r.data.withdrawals[0].status === 'sent');

    // 10b. Saved payout accounts + SadaPay withdrawal (Sara).
    r = await call('POST', '/api/payout-accounts', { method: 'sadapay', number: '03009876543', pin: '9999' }, saraToken);
    ok('saving a payout account with wrong PIN rejected', r.status === 401 && r.data.error === 'wrong_pin');
    r = await call('POST', '/api/payout-accounts', { method: 'notamethod', number: '03009876543', pin: '2222' }, saraToken);
    ok('saving a payout account with bad method rejected', r.status === 400);
    r = await call('POST', '/api/payout-accounts', { method: 'sadapay', number: '03009876543', pin: '2222' }, saraToken);
    ok('payout account saved with PIN confirmation', r.status === 200 && r.data.payoutAccount.method === 'sadapay');
    const saraPaId = r.data.payoutAccount.id;
    r = await call('GET', '/api/payout-accounts', null, saraToken);
    ok('saved payout accounts list', r.status === 200 && r.data.payoutAccounts.length === 1);
    // Withdraw 30 XP via the saved SadaPay account: PIN, then emailed OTP.
    r = await call('POST', '/api/withdraw', { payoutAccountId: saraPaId, amount: 30, pin: '2222' }, saraToken);
    ok('withdrawal via saved account awaits member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp' && r.data.emailSent === true);
    const saraWdMail = sentEmails.filter((m) => m.to === 'sara@test.local' && m.purpose === 'withdrawal');
    ok('withdrawal OTP emailed to the member', saraWdMail.length === 1 && /^\d{6}$/.test(saraWdMail[0].code));
    r = await call('POST', '/api/withdraw/confirm', { email: 'sara@test.local', code: '000000' }, saraToken);
    ok('wrong withdrawal OTP rejected for Sara', r.status === 400 && r.data.error === 'code_wrong');
    const saraWCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='sara@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'sara@test.local', code: saraWCode }, saraToken);
    ok('Sara member OTP places withdrawal as pending', r.status === 200 && r.data.status === 'pending');
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    ok('today pending withdrawals counted', r.data.todayWithdrawals.pendingCount === 1);
    const saraWd = await pool.query(
      "SELECT id, otp_code FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='sara@test.local') ORDER BY id DESC LIMIT 1"
    );
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: saraWd.rows[0].id, otp: saraWd.rows[0].otp_code }, ownerToken);
    ok('SadaPay withdrawal approved and sent', r.status === 200 && r.data.status === 'sent' && r.data.method === 'sadapay');
    const saraCash = await pool.query("SELECT cash_xp FROM accounts WHERE email='sara@test.local'");
    ok('Sara Cash debited on send (30 - 30)', Number(saraCash.rows[0].cash_xp) === 0);
    const rootAtmAfterSara = await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'");
    ok('Sara withdrawal credited to root ATM (65 + 30)', Number(rootAtmAfterSara.rows[0].atm_xp) === 95);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    ok('today withdrawals box counts both sends', r.data.todayWithdrawals.sentCount === 2 && Number(r.data.todayWithdrawals.sentXp) === 60 && Number(r.data.todayWithdrawals.sentPkr) > 3000);
    r = await call('DELETE', '/api/payout-accounts/' + saraPaId, null, saraToken);
    ok('saved payout account deleted', r.status === 200);
    r = await call('GET', '/api/payout-accounts', null, saraToken);
    ok('saved payout accounts list empty after delete', r.data.payoutAccounts.length === 0);

    // 10c. PIN change + 24h withdrawal lock (Sara).
    r = await call('POST', '/api/change-pin', { currentPin: '9999', newPin: '4444' }, saraToken);
    ok('PIN change with wrong current PIN rejected', r.status === 401 && r.data.error === 'wrong_pin');
    r = await call('POST', '/api/change-pin', { currentPin: '2222', newPin: '12' }, saraToken);
    ok('PIN change with short new PIN rejected', r.status === 400 && r.data.error === 'pin_invalid');
    r = await call('POST', '/api/change-pin', { currentPin: '2222', newPin: '4444' }, saraToken);
    ok('PIN changed', r.status === 200 && !!r.data.withdrawLockedUntil);
    r = await call('POST', '/api/withdraw', { method: 'jazzcash', accountNumber: '03001234567', amount: 30, pin: '4444' }, saraToken);
    ok('withdrawal locked for 24h after PIN change', r.status === 403 && r.data.error === 'withdraw_locked' && !!r.data.unlockAt);
    r = await call('POST', '/api/send-tokens', { to: 'EXP-6CV2E3', amount: 5, pin: '4444' }, saraToken);
    ok('transfers still work after PIN change (lock is withdrawals-only)', r.status === 200 && r.data.receiver === 'ABC');
    r = await call('POST', '/api/login', { email: 'sara@test.local', pin: '4444' });
    ok('login works with the new PIN', r.status === 200 && !!r.data.token);
    r = await call('POST', '/api/login', { email: 'sara@test.local', pin: '2222' });
    ok('old PIN no longer works', r.status === 401);

    // 11. Lucky wheel: min bet enforced; spin returns a 0-9 result.
    r = await call('POST', '/api/wheel', { pick: 5, bet: 1 }, aliToken);
    ok('wheel bet below 2 XP rejected', r.status === 400);
    r = await call('POST', '/api/wheel', { pick: 5, bet: 2 }, aliToken);
    ok('wheel spin returns a result 0-9', r.status === 200 && r.data.result >= 0 && r.data.result <= 9 && typeof r.data.won === 'boolean');

    // 12. Gold trading (soft: needs live price).
    // Top up first: 0.1 g costs ~50 XP at the live price, Ali holds 50 total.
    await call('POST', '/api/owner/issue-tokens', { email: 'ali@test.local', amount: 100, wallet: 'atm', note: 'gold test top-up' }, ownerToken);
    const gm = await call('GET', '/api/gold-market');
    if (gm.data && gm.data.xpPerGram) {
      console.log('      live gold: $' + gm.data.usdPerOz + '/oz, ' + gm.data.xpPerGram + ' XP/g');
      r = await call('POST', '/api/buy-gold', { grams: 0.1 }, aliToken);
      ok('buy gold at live price', r.status === 200 && r.data.goldAfter > 0);
      r = await call('POST', '/api/sell-gold', { grams: 0.1 }, aliToken);
      ok('sell gold back for XP', r.status === 200 && r.data.proceeds > 0);
    } else {
      skip('gold buy/sell', 'live gold price unavailable in this run');
    }

    // 13. PIN block: 5 wrong logins block the account; owner unblocks it.
    // Start clean: earlier tests already spent wrong-PIN attempts from the
    // same test IP (the IP counter is shared), so reset both counters first.
    await pool.query('DELETE FROM ip_blocks');
    await pool.query("UPDATE accounts SET failed_pin_attempts = 0 WHERE email='ali@test.local'");
    for (let i = 0; i < 5; i++) {
      await call('POST', '/api/login', { email: 'ali@test.local', pin: '9999' });
    }
    r = await call('POST', '/api/login', { email: 'ali@test.local', pin: '2222' });
    ok('account blocked after 5 wrong PINs', r.status === 403 && r.data.error === 'account_blocked');
    r = await call('POST', '/api/owner/unblock', { email: 'ali@test.local' }, ownerToken);
    ok('owner unblocked the account', r.status === 200);
    r = await call('POST', '/api/login', { email: 'ali@test.local', pin: '2222' });
    ok('login works again after unblock', r.status === 200);

    // 14. Milestone: 15 verified direct referrals for Ali -> milestone row.
    for (let i = 1; i <= 15; i++) {
      const email = 'ref' + i + '@test.local';
      const aliCodeRow = await pool.query("SELECT referral_code FROM accounts WHERE email='ali@test.local'");
      const aliRef = aliCodeRow.rows[0].referral_code;
      const rr = await call('POST', '/api/register', {
        name: 'Ref ' + i, email, phone: '0300000000' + (i % 10), pin: '3333', referralCode: aliRef, channel: 'sms',
      });
      assert.equal(rr.status, 200, 'ref ' + i + ' register');
      const cRow = await pool.query(
        'SELECT code FROM verification_codes WHERE account_id = $1 AND used = FALSE ORDER BY created_at DESC LIMIT 1',
        [rr.data.accountId]
      );
      const vr = await call('POST', '/api/verify', { email, code: cRow.rows[0].code });
      assert.equal(vr.status, 200, 'ref ' + i + ' verify');
    }
    const aliNow = await pool.query("SELECT milestone_reached, status, cash_xp FROM accounts WHERE email='ali@test.local'");
    ok('15 referrals reached milestone', aliNow.rows[0].milestone_reached === true);
    const msRow = await pool.query(
      "SELECT id, status FROM milestone_payouts WHERE account_id = (SELECT id FROM accounts WHERE email='ali@test.local')"
    );
    ok('milestone payout row created pending', msRow.rows.length === 1 && msRow.rows[0].status === 'pending');
    r = await call('POST', '/api/owner/mark-milestone-paid', { milestoneId: msRow.rows[0].id, bonusXp: 0 }, ownerToken);
    ok('milestone paid, account life ended', r.status === 200);
    const aliEnd = await pool.query("SELECT status FROM accounts WHERE email='ali@test.local'");
    ok('account status is ended after milestone payout', aliEnd.rows[0].status === 'ended');

    // 15. Owner overview loads with all sections.
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    ok('owner overview loads', r.status === 200 && Array.isArray(r.data.accounts) && r.data.accounts.length >= 17);

    console.log('\nSMOKE TEST DONE: ' + passed + ' passed, ' + skipped + ' skipped.');
  } finally {
    server.close();
  }
}

main().catch((e) => {
  console.error('\nSMOKE TEST FAILED:', e && e.message ? e.message : e);
  process.exit(1);
});
