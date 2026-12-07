// End-to-end smoke test against an in-memory Postgres (pg-mem).
// Run: npm test        (no real database, no network accounts needed)
// Prices are seeded into the DB cache right after section 1, so every
// XP/USD math below is deterministic (seeded: 1 XP = 368.21 PKR /
// 1.3333 USDT / 1.2318 EUR, USD = 276.10 PKR, BTC = 90000 USD).
// The live price check in section 1 is the only soft/live part.
process.env.PG_MEM = '1';
process.env.ADMIN_PIN = '1234';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { getPool, runSchema, convertGoldHoldings, topUpSupply } = require('../src/db');
const { getXp24hStats, parseKlines, getGoldLine, getBtcUsd, xpBtcValue, xpValuesFromRates } = require('../src/prices');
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

    // Seed deterministic prices for the rest of the run: a fresh cache row
    // (< 1h old) is used without any live fetch, so every XP/USD math
    // below is exact. Seeded: 1 XP = 368.21 PKR / 1.3333 USDT / 1.2318 EUR,
    // USD = 276.10 PKR, BTC = 90000 USD, gold $3800/oz.
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('xp', '{"xpPkr":368.21,"xpUsdt":1.3333,"xpEur":1.2318}'::jsonb, now()),
       ('usdpkr', '{"usdPkr":276.10}'::jsonb, now()),
       ('btcusd', '{"btcUsd":90000}'::jsonb, now()),
       ('gold', '{"usdPerOz":3800}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    r = await call('GET', '/api/token-price');
    ok('seeded token-price is deterministic', r.status === 200 && r.data.xpPkr === 368.21 && r.data.xpUsdt === 1.3333 && r.data.xpEur === 1.2318 && r.data.xpBtc === 0.00001481 && r.data.usdPkr === 276.10 && r.data.stale === false);
    // Keep the seeded EUR/USDT ratio when the PKR price is moved, so
    // the triple stays internally consistent inside fixtures.
    const setXpPrice = async (v) => {
      await pool.query(
        "UPDATE price_cache SET value_json = $1::jsonb, updated_at = now() WHERE key = 'xp'",
        [JSON.stringify({ xpPkr: v, xpUsdt: Math.round((v * 1.3333 / 368.21) * 10000) / 10000, xpEur: Math.round((v * 1.2318 / 368.21) * 10000) / 10000 })]
      );
    };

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
    // Live supply (owner order 2026-12-07): boot no longer tops the
    // supply up — topUpSupply only reads the live total (0 XP here:
    // the root was just created with an empty ATM). The house is
    // funded by the admin minting XP to the root account itself.
    const topUp = await topUpSupply(pool);
    ok('boot top-up creates nothing (live total is 0 XP)', topUp.toppedUp === 0 && topUp.total === 0);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'root@test.local', amount: 10000, wallet: 'atm', note: 'house seed' }, ownerToken);
    ok('admin mints 10,000 XP to the house to fund it', r.status === 200 && r.data.balanceAfter === 10000);
    const rootAtm0 = await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'");
    ok('root ATM holds the minted 10,000 XP', Number(rootAtm0.rows[0].atm_xp) === 10000);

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
    let saraToken = r.data.token;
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
    // Root ATM = 10000 (minted seed) - 10 (Ali referral) - 10 (Sara
    // referral) + 15 (Sara move fee) + 15 (Ali move fee) + 5
    // (transfer) = 10015. The two issues (Ali 100, Sara 100) are
    // mints now — they no longer deduct from the house.
    ok('receiver ATM credited', Number(rootAtm.rows[0].atm_xp) === 10015);

    // 10. Withdrawal (two-step: PIN, then member OTP by email, then owner
    // approves in 1 tap). Wallet address ONLY (no JazzCash/Easypaisa/bank),
    // Cash only, min 30 XP, flat 0.2 XP fee, paid in USD at the live rate.
    const ALI_WALLET = '0x5555555555555555555555555555555555555555';
    r = await call('POST', '/api/withdraw', { walletAddress: 'not-a-wallet', amount: 30, pin: '2222' }, aliToken);
    ok('bad wallet address rejected', r.status === 400 && r.data.error === 'wallet_address_invalid');
    r = await call('POST', '/api/withdraw', { walletAddress: ALI_WALLET, amount: 30, pin: '2222' }, aliToken);
    ok('wallet withdrawal request created awaiting member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp');
    r = await call('POST', '/api/withdraw', { walletAddress: ALI_WALLET, amount: 20, pin: '2222' }, aliToken);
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
    // No owner approval code any more (removed 2026-12-06): no code is
    // generated for the withdrawal and approval needs only the id.
    const wdRow = await pool.query(
      "SELECT id, method, otp_code FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='ali@test.local') ORDER BY id DESC LIMIT 1"
    );
    const wdId = wdRow.rows[0].id;
    ok('withdrawal is stored as a wallet payout', wdRow.rows[0].method === 'wallet');
    ok('no owner approval code is generated for a withdrawal', !wdRow.rows[0].otp_code);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const wdInOverview = r.data.pendingWithdrawals.find((w) => w.id === wdId);
    ok('overview returns the pending withdrawal without any code', !!wdInOverview && !('otp_code' in wdInOverview) && !('otp_expires_at' in wdInOverview));
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: 999999 }, ownerToken);
    ok('approve unknown withdrawal rejected', r.status === 400);
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: wdId }, ownerToken);
    ok('one-tap approve (no code) marks withdrawal Sent', r.status === 200 && r.data.status === 'sent' && r.data.method === 'wallet');
    ok('withdrawal fee is flat 0.2 XP, net 29.8 XP', r.data.feeXp === 0.2 && r.data.netXp === 29.8);
    ok('withdrawal USD math: 29.8 x 368.21 / 276.10 = $39.74', r.data.amountUsd === 39.74);
    ok('receipt carries the wallet address', r.data.accountNumber === ALI_WALLET);
    const wdUsd = await pool.query('SELECT amount_usd FROM withdrawals WHERE id = $1', [wdId]);
    ok('USD amount stored on the withdrawal row', Number(wdUsd.rows[0].amount_usd) === 39.74);
    const aliCash = await pool.query("SELECT cash_xp FROM accounts WHERE email='ali@test.local'");
    ok('Cash debited on send (60 - 30)', Number(aliCash.rows[0].cash_xp) === 30);
    const rootAtmAfterWd = await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'");
    ok('withdrawn XP credited to root ATM (10015 + 30)', Number(rootAtmAfterWd.rows[0].atm_xp) === 10045);
    r = await call('GET', '/api/withdrawals', null, aliToken);
    ok('member sees withdrawal as sent', r.data.withdrawals[0].status === 'sent');

    // 10b. Saved wallet addresses + wallet withdrawal (Sara).
    const SARA_WALLET = '0xAbC1234567890aBcDeF1234567890AbCdEf12345';
    r = await call('POST', '/api/payout-accounts', { method: 'wallet', number: SARA_WALLET, pin: '9999' }, saraToken);
    ok('saving a payout account with wrong PIN rejected', r.status === 401 && r.data.error === 'wrong_pin');
    r = await call('POST', '/api/payout-accounts', { method: 'jazzcash', number: '03009876543', pin: '2222' }, saraToken);
    ok('local method rejected for payout accounts', r.status === 400 && r.data.error === 'method_invalid');
    r = await call('POST', '/api/payout-accounts', { method: 'sadapay', number: '03009876543', pin: '2222' }, saraToken);
    ok('SadaPay rejected for payout accounts', r.status === 400 && r.data.error === 'method_invalid');
    r = await call('POST', '/api/payout-accounts', { method: 'wallet', number: 'short', pin: '2222' }, saraToken);
    ok('bad wallet address rejected for payout accounts', r.status === 400 && r.data.error === 'wallet_address_invalid');
    r = await call('POST', '/api/payout-accounts', { method: 'wallet', number: SARA_WALLET, pin: '2222' }, saraToken);
    ok('wallet address saved with PIN confirmation', r.status === 200 && r.data.payoutAccount.method === 'wallet' && r.data.payoutAccount.number === SARA_WALLET);
    const saraPaId = r.data.payoutAccount.id;
    r = await call('GET', '/api/payout-accounts', null, saraToken);
    ok('saved wallet addresses list', r.status === 200 && r.data.payoutAccounts.length === 1 && r.data.payoutAccounts[0].method === 'wallet');
    // Withdraw 30 XP via the saved wallet address: PIN, then emailed OTP.
    r = await call('POST', '/api/withdraw', { payoutAccountId: saraPaId, amount: 30, pin: '2222' }, saraToken);
    ok('withdrawal via saved wallet awaits member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp' && r.data.emailSent === true);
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
      "SELECT id FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='sara@test.local') ORDER BY id DESC LIMIT 1"
    );
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: saraWd.rows[0].id }, ownerToken);
    ok('wallet withdrawal approved and sent (no code)', r.status === 200 && r.data.status === 'sent' && r.data.method === 'wallet');
    ok('Sara withdrawal fee 0.2 XP, net 29.8 XP, $39.74', r.data.feeXp === 0.2 && r.data.netXp === 29.8 && r.data.amountUsd === 39.74);
    const saraCash = await pool.query("SELECT cash_xp FROM accounts WHERE email='sara@test.local'");
    ok('Sara Cash debited on send (30 - 30)', Number(saraCash.rows[0].cash_xp) === 0);
    const rootAtmAfterSara = await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'");
    ok('Sara withdrawal credited to root ATM (10045 + 30)', Number(rootAtmAfterSara.rows[0].atm_xp) === 10075);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    ok('today withdrawals box counts both sends in USD', r.data.todayWithdrawals.sentCount === 2 && Number(r.data.todayWithdrawals.sentXp) === 60 && Math.abs(Number(r.data.todayWithdrawals.sentUsd) - 79.48) < 0.01);
    r = await call('DELETE', '/api/payout-accounts/' + saraPaId, null, saraToken);
    ok('saved wallet address deleted', r.status === 200);
    r = await call('GET', '/api/payout-accounts', null, saraToken);
    ok('saved wallet addresses list empty after delete', r.data.payoutAccounts.length === 0);

    // 10c. PIN change + 24h withdrawal lock (Sara).
    r = await call('POST', '/api/change-pin', { currentPin: '9999', newPin: '4444' }, saraToken);
    ok('PIN change with wrong current PIN rejected', r.status === 401 && r.data.error === 'wrong_pin');
    r = await call('POST', '/api/change-pin', { currentPin: '2222', newPin: '12' }, saraToken);
    ok('PIN change with short new PIN rejected', r.status === 400 && r.data.error === 'pin_invalid');
    r = await call('POST', '/api/change-pin', { currentPin: '2222', newPin: '4444' }, saraToken);
    ok('PIN changed', r.status === 200 && !!r.data.withdrawLockedUntil);
    r = await call('POST', '/api/withdraw', { walletAddress: SARA_WALLET, amount: 30, pin: '4444' }, saraToken);
    ok('withdrawal locked for 24h after PIN change', r.status === 403 && r.data.error === 'withdraw_locked' && !!r.data.unlockAt);
    r = await call('POST', '/api/send-tokens', { to: 'EXP-6CV2E3', amount: 5, pin: '4444' }, saraToken);
    ok('transfers still work after PIN change (lock is withdrawals-only)', r.status === 200 && r.data.receiver === 'ABC');
    r = await call('POST', '/api/login', { email: 'sara@test.local', pin: '4444' });
    ok('login works with the new PIN', r.status === 200 && !!r.data.token);
    r = await call('POST', '/api/login', { email: 'sara@test.local', pin: '2222' });
    ok('old PIN no longer works', r.status === 401);

    // 11. Lucky wheel: min bet enforced (10 XP); the bet comes from
    // the Game balance only — never directly from ATM.
    r = await call('POST', '/api/wheel', { pick: 5, bet: 9 }, aliToken);
    ok('wheel bet below 10 XP rejected', r.status === 400 && r.data.error === 'min_bet_10');
    r = await call('POST', '/api/wheel', { pick: 5, bet: 10 }, aliToken);
    ok('wheel bet refused without Game balance (transfer first)', r.status === 400 && r.data.error === 'insufficient_game');
    // Ali: ATM 20, Cash 30 (after §8-§10). Move the whole ATM to Game.
    r = await call('POST', '/api/move-to-game', { amount: 20, pin: '2222' }, aliToken);
    ok('Ali moves 20 XP to Game balance', r.status === 200 && r.data.gameAfter === 20 && r.data.atmAfter === 0);
    r = await call('POST', '/api/wheel', { pick: 5, bet: 10 }, aliToken);
    ok('wheel spin returns a result 0-9', r.status === 200 && r.data.result >= 0 && r.data.result <= 9 && typeof r.data.won === 'boolean' && typeof r.data.gameAfter === 'number');
    const aliAfterWheel = await pool.query("SELECT atm_xp FROM accounts WHERE email='ali@test.local'");
    ok('wheel bet did not touch ATM (still 0)', Number(aliAfterWheel.rows[0].atm_xp) === 0);

    // 11b. Code Breaker (Sara, PIN now 4444; ATM 50, Cash 0, Game 0).
    // Stakes come from the Game balance only — transfer first.
    r = await call('POST', '/api/login', { email: 'sara@test.local', pin: '4444' });
    ok('Sara re-login for Code Breaker', r.status === 200 && !!r.data.token);
    saraToken = r.data.token;
    r = await call('POST', '/api/codebreaker/start', { stake: 9 }, saraToken);
    ok('Code Breaker stake below 10 XP rejected', r.status === 400 && r.data.error === 'min_bet_10');
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, saraToken);
    ok('Code Breaker stake refused without Game balance (transfer first)', r.status === 400 && r.data.error === 'insufficient_game');
    r = await call('POST', '/api/move-to-game', { amount: 50, pin: '4444' }, saraToken);
    ok('Sara moves 50 XP to Game balance', r.status === 200 && r.data.gameAfter === 50 && r.data.atmAfter === 0);
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, saraToken);
    ok('Code Breaker game started, 8 attempts', r.status === 200 && !!r.data.gameId && r.data.attemptsLeft === 8 && r.data.gameAfter === 40);
    const cbGameId = r.data.gameId;
    ok('game start response leaks no secret', !('secret' in r.data));
    // Force a known secret to test feedback incl. duplicate digits.
    await pool.query("UPDATE code_breaker_games SET secret = '1122' WHERE id = $1", [cbGameId]);
    r = await call('POST', '/api/codebreaker/guess', { gameId: cbGameId, guess: '1212' }, saraToken);
    ok('duplicate digits: secret 1122, guess 1212 -> 2 exact 2 partial', r.status === 200 && r.data.exact === 2 && r.data.partial === 2 && r.data.attemptsLeft === 7 && r.data.status === 'in_progress');
    ok('secret stays hidden while the game is open', r.data.secret === null && !JSON.stringify(r.data).includes('"1122"'));
    r = await call('POST', '/api/codebreaker/guess', { gameId: cbGameId, guess: '12' }, saraToken);
    ok('short guess rejected', r.status === 400 && r.data.error === 'guess_invalid');
    for (let i = 0; i < 7; i++) {
      r = await call('POST', '/api/codebreaker/guess', { gameId: cbGameId, guess: '0000' }, saraToken);
    }
    ok('8 wrong tries loses the game and reveals the code', r.status === 200 && r.data.status === 'lost' && r.data.attemptsLeft === 0 && r.data.secret === '1122');
    const saraAfterLose = await pool.query("SELECT game_xp FROM accounts WHERE email='sara@test.local'");
    ok('lost stake is not refunded (Game still 40)', Number(saraAfterLose.rows[0].game_xp) === 40);
    r = await call('POST', '/api/codebreaker/guess', { gameId: cbGameId, guess: '1122' }, saraToken);
    ok('guessing a finished game rejected', r.status === 400 && r.data.error === 'game_finished');
    // Win tiers: 5x (<=4 tries), 3x (5-6), 2x (7-8).
    async function forceWin(stake, secret, wrongBefore) {
      const s = await call('POST', '/api/codebreaker/start', { stake }, saraToken);
      assert.equal(s.status, 200, 'start game stake ' + stake);
      const gid = s.data.gameId;
      await pool.query('UPDATE code_breaker_games SET secret = $1 WHERE id = $2', [secret, gid]);
      for (let i = 0; i < wrongBefore; i++) {
        const g = await call('POST', '/api/codebreaker/guess', { gameId: gid, guess: '0000' }, saraToken);
        assert.equal(g.status, 200, 'wrong guess ' + (i + 1));
      }
      const w = await call('POST', '/api/codebreaker/guess', { gameId: gid, guess: secret }, saraToken);
      return w;
    }
    r = await forceWin(10, '1234', 0);
    ok('win in 1 try pays 5x (stake 10 -> 50 XP)', r.status === 200 && r.data.status === 'won' && r.data.attemptsUsed === 1 && r.data.payout === 50 && r.data.gameAfter === 80);
    r = await forceWin(10, '5678', 4);
    ok('win in 5 tries pays 3x (stake 10 -> 30 XP)', r.status === 200 && r.data.status === 'won' && r.data.attemptsUsed === 5 && r.data.payout === 30 && r.data.gameAfter === 100);
    r = await forceWin(10, '9012', 6);
    ok('win in 7 tries pays 2x (stake 10 -> 20 XP)', r.status === 200 && r.data.status === 'won' && r.data.attemptsUsed === 7 && r.data.payout === 20 && r.data.gameAfter === 110);
    // Stake order: the Game balance only — ATM and Cash are untouched.
    const saraBalBefore = await pool.query("SELECT atm_xp, cash_xp, game_xp FROM accounts WHERE email='sara@test.local'");
    const saraGameBefore = Number(saraBalBefore.rows[0].game_xp);
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, saraToken);
    ok('stake draws from Game balance only (ATM + Cash untouched)', r.status === 200 && r.data.gameAfter === saraGameBefore - 10);
    const saraBalAfterStake = await pool.query("SELECT atm_xp, cash_xp FROM accounts WHERE email='sara@test.local'");
    ok('ATM and Cash unchanged by a stake', Number(saraBalAfterStake.rows[0].atm_xp) === Number(saraBalBefore.rows[0].atm_xp) && Number(saraBalAfterStake.rows[0].cash_xp) === Number(saraBalBefore.rows[0].cash_xp));
    const cbOpenId = r.data.gameId;
    await pool.query("UPDATE code_breaker_games SET secret = '4321' WHERE id = $1", [cbOpenId]);
    r = await call('POST', '/api/codebreaker/guess', { gameId: cbOpenId, guess: '4321' }, saraToken);
    ok('stake-order game won 5x back to Game balance', r.status === 200 && r.data.status === 'won' && r.data.payout === 50 && r.data.gameAfter === saraGameBefore + 40);
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, saraToken);
    const cbStillOpen = r.data.gameId;
    r = await call('GET', '/api/codebreaker/history', null, saraToken);
    const openGame = r.data.games.find((g) => g.id === cbStillOpen);
    ok('history hides the secret of an open game', r.status === 200 && !!openGame && openGame.status === 'in_progress' && openGame.secret === null);
    const wonGame = r.data.games.find((g) => g.id === cbOpenId);
    ok('history shows a finished game with its payout', !!wonGame && wonGame.status === 'won' && wonGame.payout === 50);

    // 11c. Account status tags (G): unverified -> null; verified 0 balance
    // -> verified; verified + XP -> active; pending withdrawal -> withdraw.
    const TAG_WALLET = '0x6666666666666666666666666666666666666666';
    r = await call('POST', '/api/register', {
      name: 'Tag Test', email: 'tag@test.local', phone: '03000000003', pin: '2222',
      referralCode: 'EXP-6CV2E3', channel: 'sms',
    });
    ok('tag member registered', r.status === 200 && !!r.data.accountId);
    r = await call('POST', '/api/login', { email: 'tag@test.local', pin: '2222' });
    ok('tag member login works', r.status === 200 && !!r.data.token);
    const tagToken = r.data.token;
    r = await call('GET', '/api/me', null, tagToken);
    ok('unverified account has no status tag', r.status === 200 && r.data.statusTag === null);
    const tagCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='tag@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'tag@test.local', code: tagCode });
    ok('tag member verified', r.status === 200 && r.data.verified === true);
    r = await call('GET', '/api/me', null, tagToken);
    ok('verified account with 0 balance is "verified"', r.data.statusTag === 'verified');
    r = await call('POST', '/api/owner/issue-tokens', { email: 'tag@test.local', amount: 100, wallet: 'atm', note: 'tag test' }, ownerToken);
    ok('owner issued 100 XP to tag member', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('GET', '/api/me', null, tagToken);
    ok('verified account holding XP is "active"', r.data.statusTag === 'active');
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const tagInOverview = r.data.accounts.find((a) => a.email === 'tag@test.local');
    ok('owner overview carries the active tag', !!tagInOverview && tagInOverview.statusTag === 'active');
    r = await call('POST', '/api/move-to-cash', { amount: 30, pin: '2222' }, tagToken);
    ok('tag member moves 30 XP to Cash (15 fee)', r.status === 200 && r.data.atmAfter === 55 && r.data.cashAfter === 30);
    r = await call('POST', '/api/withdraw', { walletAddress: TAG_WALLET, amount: 30, pin: '2222' }, tagToken);
    ok('tag member withdrawal awaits member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp');
    r = await call('GET', '/api/me', null, tagToken);
    ok('withdrawal in progress turns the tag blue ("withdraw")', r.data.statusTag === 'withdraw');
    const tagWCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='tag@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'tag@test.local', code: tagWCode }, tagToken);
    ok('tag member OTP places withdrawal as pending', r.status === 200 && r.data.status === 'pending');
    r = await call('GET', '/api/me', null, tagToken);
    ok('pending withdrawal still shows "withdraw"', r.data.statusTag === 'withdraw');
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const tagInOverview2 = r.data.accounts.find((a) => a.email === 'tag@test.local');
    ok('owner overview carries the withdraw tag', !!tagInOverview2 && tagInOverview2.statusTag === 'withdraw');
    const tagWd = await pool.query(
      "SELECT id FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='tag@test.local') ORDER BY id DESC LIMIT 1"
    );
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: tagWd.rows[0].id }, ownerToken);
    ok('tag member withdrawal sent', r.status === 200 && r.data.status === 'sent' && r.data.amountUsd === 39.74);
    r = await call('GET', '/api/me', null, tagToken);
    ok('after the send the tag falls back to "active" (ATM 55 left)', r.data.statusTag === 'active');

    // 11d. Landing page + XP price display rule (E) + status badge markup.
    const homeRes = await fetch(base + '/');
    const homeHtml = await homeRes.text();
    ok('home serves 200 HTML', homeRes.status === 200 && homeHtml.includes('<html'));
    ok('landing has the registration form up front', ['regName', 'regEmail', 'regPin', 'regRef', 'registerBtn'].every((id) => homeHtml.includes('id="' + id + '"')));
    ok('landing has share buttons', homeHtml.includes('id="shareWa"') && homeHtml.includes('id="shareFb"') && homeHtml.includes('id="copyLinkBtn"'));
    ok('landing has OG + Twitter meta tags', homeHtml.includes('property="og:title"') && homeHtml.includes('property="og:image"') && homeHtml.includes('name="twitter:card"') && homeHtml.includes('og-image.png'));
    ok('landing has the hero chart and the XP terminal', homeHtml.includes('id="heroChart"') && homeHtml.includes('id="xpChart"') && homeHtml.includes('id="homeXpUsd"'));
    ok('served HTML never shows the pricing formula', !/yuan/i.test(homeHtml));
    const ogRes = await fetch(base + '/og-image.png');
    ok('og-image.png serves 200 as an image', ogRes.status === 200 && (ogRes.headers.get('content-type') || '').startsWith('image/'));
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('app.js has no pricing formula text', !/yuan/i.test(appJs));
    ok('status badge renders next to the member name', appJs.includes("esc(d.account.name) + ' ' + statusBadge(d.statusTag)"));
    ok('status badge renders next to owner-list names', appJs.includes("statusBadge(a.statusTag) + '</td><td>' + esc(a.email)"));
    const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('badge colours defined (grey / green / blue)', stylesCss.includes('.vbadge') && stylesCss.includes('.vbadge.active') && stylesCss.includes('.vbadge.withdraw'));
    ok('unconverted gold shows read-only in My Account', appJs.includes('goldGrams > 0') && appJs.includes('converts to XP once a gold price is saved'));

    // 12. XP-only trading terminal (F2): gold conversion, XP candles,
    // position math, TP/SL, isolated + cross liquidation.
    // (a) Gold conversion migration: holdings convert at the last saved
    // gold price; with no saved price they are left untouched.
    const XP_PER_GRAM = Math.round(((3800 / 31.1035) * 276.10 / 368.21) * 100) / 100;
    ok('gold conversion rate is 91.61 XP/g at seeded prices', XP_PER_GRAM === 91.61);
    r = await call('POST', '/api/owner/create-account', {
      name: 'Gold Holder', email: 'gold@test.local', phone: '03000000004', pin: '2222',
    }, ownerToken);
    ok('gold holder account created', r.status === 200 && !!r.data.accountId);
    await pool.query("UPDATE accounts SET gold_grams = 2 WHERE email='gold@test.local'");
    let conv = await convertGoldHoldings(pool);
    ok('gold holdings converted to XP', conv.converted === 1 && conv.xpPerGram === 91.61);
    let gh = await pool.query("SELECT atm_xp, gold_grams FROM accounts WHERE email='gold@test.local'");
    ok('holder ATM credited 2g x 91.61, gold zeroed', Number(gh.rows[0].atm_xp) === 183.22 && Number(gh.rows[0].gold_grams) === 0);
    const ghLed = await pool.query(
      "SELECT amount FROM token_ledger WHERE account_id = (SELECT id FROM accounts WHERE email='gold@test.local') AND kind = 'gold_converted'"
    );
    ok('conversion written to the ledger', ghLed.rows.length === 1 && Number(ghLed.rows[0].amount) === 183.22);
    conv = await convertGoldHoldings(pool);
    ok('conversion is idempotent (second run converts 0)', conv.converted === 0);
    r = await call('POST', '/api/owner/create-account', {
      name: 'Gold Holder 2', email: 'gold2@test.local', phone: '03000000005', pin: '2222',
    }, ownerToken);
    ok('second gold holder created', r.status === 200 && !!r.data.accountId);
    await pool.query("UPDATE accounts SET gold_grams = 1 WHERE email='gold2@test.local'");
    await pool.query("DELETE FROM price_cache WHERE key = 'gold'");
    conv = await convertGoldHoldings(pool);
    ok('no saved gold price: holdings left untouched', conv.converted === 0 && conv.skipped === true);
    gh = await pool.query("SELECT gold_grams FROM accounts WHERE email='gold2@test.local'");
    ok('holder still holds 1 g (never silently zeroed)', Number(gh.rows[0].gold_grams) === 1);
    await pool.query(
      "INSERT INTO price_cache (key, value_json, updated_at) VALUES ('gold', '{\"usdPerOz\":3800}'::jsonb, now())"
    );
    conv = await convertGoldHoldings(pool);
    ok('conversion runs once a price is saved again', conv.converted === 1);
    gh = await pool.query("SELECT atm_xp, gold_grams FROM accounts WHERE email='gold2@test.local'");
    ok('second holder ATM credited 91.61, gold zeroed', Number(gh.rows[0].atm_xp) === 91.61 && Number(gh.rows[0].gold_grams) === 0);

    // (b) XP candles: bucketing from real sampled prices only.
    await pool.query('DELETE FROM xp_prices');
    await pool.query(
      `INSERT INTO xp_prices (price_pkr, sampled_at) VALUES
       (60, '2026-12-06T00:01:00Z'), (62, '2026-12-06T00:05:00Z'), (61, '2026-12-06T00:10:00Z'),
       (63, '2026-12-06T00:16:00Z'), (65, '2026-12-06T00:20:00Z')`
    );
    const BUCKET_A = Date.parse('2026-12-06T00:00:00Z');
    const BUCKET_B = Date.parse('2026-12-06T00:15:00Z');
    r = await call('GET', '/api/xp-candles?timeframe=15m');
    const cA = r.data.candles.find((c) => c.t === BUCKET_A);
    const cB = r.data.candles.find((c) => c.t === BUCKET_B);
    ok('15m candles bucket real samples (60/62/60/61)', r.status === 200 && !!cA && cA.o === 60 && cA.h === 62 && cA.l === 60 && cA.c === 61);
    ok('15m second bucket (63/65/63/65)', !!cB && cB.o === 63 && cB.h === 65 && cB.l === 63 && cB.c === 65);
    ok('candles carry the live XP price', r.data.currentPricePkr === 368.21);
    r = await call('GET', '/api/xp-candles?timeframe=1h');
    const cH = r.data.candles.find((c) => c.t === BUCKET_A);
    ok('1h candle merges both buckets (60/65/60/65)', !!cH && cH.o === 60 && cH.h === 65 && cH.l === 60 && cH.c === 65);
    r = await call('GET', '/api/xp-candles?timeframe=banana');
    ok('bad timeframe falls back to 15m', r.status === 200 && r.data.tf === '15m');

    // (c) Positions: open/close math, TP/SL, liquidations. Margins come
    // from the Game balance only — never directly from ATM.
    // Sara: ATM 0, Cash 0, Game 140 (after 11b). Top up 200 ATM -> 200.
    r = await call('POST', '/api/owner/issue-tokens', { email: 'sara@test.local', amount: 200, wallet: 'atm', note: 'positions test' }, ownerToken);
    ok('Sara topped up for positions', r.status === 200 && r.data.balanceAfter === 200);
    const saraGame = async () => Number((await pool.query("SELECT game_xp FROM accounts WHERE email='sara@test.local'")).rows[0].game_xp);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 1, leverage: 10, marginMode: 'isolated' }, saraToken);
    ok('margin below 10 XP rejected', r.status === 400 && r.data.error === 'min_margin_10');
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 99999, leverage: 10, marginMode: 'isolated' }, saraToken);
    ok('margin above Game balance rejected', r.status === 400 && r.data.error === 'insufficient_game');
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 3, marginMode: 'isolated' }, saraToken);
    ok('leverage outside 1/5/10/20/50 rejected', r.status === 400 && r.data.error === 'leverage_invalid');
    // LONG win: entry 360, price +10% to 396 -> P/L +3600 PKR = +9.09 XP.
    await setXpPrice(360);
    let gameBefore = await saraGame();
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, saraToken);
    ok('LONG 10x opened at 360, margin staked', r.status === 200 && r.data.entryPricePkr === 360 && r.data.status === 'open');
    const longId = r.data.positionId;
    ok('Game balance debited by the margin', (await saraGame()) === gameBefore - 10);
    r = await call('GET', '/api/positions', null, saraToken);
    const liqLong = r.data.open.find((p) => p.id === longId);
    ok('isolated LONG liquidation price is 324', !!liqLong && liqLong.liquidationPricePkr === 324 && liqLong.notionalPkr === 36000);
    await setXpPrice(396);
    r = await call('GET', '/api/positions', null, saraToken);
    const longLive = r.data.open.find((p) => p.id === longId);
    ok('LONG +10% move: P/L +3600 PKR / +9.09 XP / +100%', !!longLive && longLive.pnlPkr === 3600 && longLive.pnlXp === 9.09 && longLive.pnlPct === 100);
    r = await call('POST', '/api/positions/close', { positionId: longId }, saraToken);
    ok('manual close credits margin + P/L (10 + 9.09)', r.status === 200 && r.data.pnlXp === 9.09 && r.data.creditXp === 19.09);
    ok('Game balance after LONG win', (await saraGame()) === gameBefore + 9.09);
    // SHORT win: entry 360, price -10% to 324 -> P/L +1800 PKR = +5.56 XP.
    await setXpPrice(360);
    gameBefore = await saraGame();
    r = await call('POST', '/api/positions/open', { direction: 'short', marginXp: 10, leverage: 5, marginMode: 'isolated' }, saraToken);
    ok('SHORT 5x opened at 360', r.status === 200 && r.data.entryPricePkr === 360);
    const shortId = r.data.positionId;
    await setXpPrice(324);
    r = await call('GET', '/api/positions', null, saraToken);
    const shortLive = r.data.open.find((p) => p.id === shortId);
    ok('SHORT -10% move: P/L +1800 PKR / +5.56 XP', !!shortLive && shortLive.pnlPkr === 1800 && shortLive.pnlXp === 5.56);
    r = await call('POST', '/api/positions/close', { positionId: shortId }, saraToken);
    ok('SHORT close credits margin + P/L (10 + 5.56)', r.status === 200 && r.data.pnlXp === 5.56 && r.data.creditXp === 15.56);
    ok('Game balance after SHORT win', (await saraGame()) === gameBefore + 5.56);
    // LONG loss: entry 360, price to 342 -> P/L -900 PKR = -2.63 XP.
    await setXpPrice(360);
    gameBefore = await saraGame();
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 5, marginMode: 'isolated' }, saraToken);
    ok('LONG 5x opened for the loss test', r.status === 200);
    const lossId = r.data.positionId;
    await setXpPrice(342);
    r = await call('GET', '/api/positions', null, saraToken);
    const lossLive = r.data.open.find((p) => p.id === lossId);
    ok('LONG -5% move: P/L -900 PKR / -2.63 XP', !!lossLive && lossLive.pnlPkr === -900 && lossLive.pnlXp === -2.63);
    r = await call('POST', '/api/positions/close', { positionId: lossId }, saraToken);
    ok('LONG loss close credits margin + P/L (10 - 2.63)', r.status === 200 && r.data.pnlXp === -2.63 && r.data.creditXp === 7.37);
    ok('Game balance after LONG loss', (await saraGame()) === gameBefore - 2.63);
    // TP hit (LONG): entry 360, TP 380, price 385 -> closed 'tp'.
    await setXpPrice(360);
    gameBefore = await saraGame();
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated', tp: 380, sl: 330 }, saraToken);
    ok('LONG with TP 380 / SL 330 opened', r.status === 200);
    const tpId = r.data.positionId;
    await setXpPrice(385);
    r = await call('GET', '/api/positions', null, saraToken);
    const tpClosed = r.data.closed.find((p) => p.id === tpId);
    ok('TP hit closes the position with reason tp (+6.49 XP)', !!tpClosed && tpClosed.closeReason === 'tp' && tpClosed.pnlXp === 6.49 && !r.data.open.find((p) => p.id === tpId));
    ok('Game balance after TP close (net +6.49: -10 margin + 16.49 credit)', (await saraGame()) === Math.round((gameBefore + 6.49) * 100) / 100);
    // SL hit (SHORT): entry 360, SL 380, price 385 -> closed 'sl'.
    await setXpPrice(360);
    gameBefore = await saraGame();
    r = await call('POST', '/api/positions/open', { direction: 'short', marginXp: 10, leverage: 10, marginMode: 'isolated', sl: 380 }, saraToken);
    ok('SHORT with SL 380 opened', r.status === 200);
    const slId = r.data.positionId;
    await setXpPrice(385);
    r = await call('GET', '/api/positions', null, saraToken);
    const slClosed = r.data.closed.find((p) => p.id === slId);
    ok('SL hit closes the position with reason sl (-6.49 XP)', !!slClosed && slClosed.closeReason === 'sl' && slClosed.pnlXp === -6.49);
    ok('Game balance after SL close (net -6.49: -10 margin + 3.51 credit)', (await saraGame()) === Math.round((gameBefore - 6.49) * 100) / 100);
    // Isolated liquidation: LONG 10x, price to the 324 liquidation price.
    await setXpPrice(360);
    gameBefore = await saraGame();
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, saraToken);
    ok('LONG opened for isolated liquidation', r.status === 200);
    const liqId = r.data.positionId;
    await setXpPrice(324);
    r = await call('GET', '/api/positions', null, saraToken);
    const liqClosed = r.data.closed.find((p) => p.id === liqId);
    ok('isolated liquidation: reason liquidation, P/L -10 XP (margin lost)', !!liqClosed && liqClosed.closeReason === 'liquidation' && liqClosed.pnlXp === -10);
    ok('Game balance after isolated liquidation (margin gone, nothing back)', (await saraGame()) === Math.round((gameBefore - 10) * 100) / 100);
    // Cross liquidation: fresh member, 30 XP moved to the Game balance,
    // LONG 10x cross, margin 10 (backing = Game 20).
    r = await call('POST', '/api/owner/create-account', {
      name: 'Cross Test', email: 'cross@test.local', phone: '03000000006', pin: '2222',
    }, ownerToken);
    ok('cross test account created', r.status === 200 && !!r.data.accountId);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'cross@test.local', amount: 30, wallet: 'atm', note: 'cross test' }, ownerToken);
    ok('cross member funded with 30 ATM', r.status === 200 && r.data.balanceAfter === 30);
    r = await call('POST', '/api/login', { email: 'cross@test.local', pin: '2222' });
    ok('cross member login works', r.status === 200 && !!r.data.token);
    const crossToken = r.data.token;
    r = await call('POST', '/api/move-to-game', { amount: 30, pin: '2222' }, crossToken);
    ok('cross member moves 30 XP to Game balance', r.status === 200 && r.data.gameAfter === 30 && r.data.atmAfter === 0);
    await setXpPrice(360);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'cross' }, crossToken);
    ok('LONG 10x Cross opened', r.status === 200);
    const crossId = r.data.positionId;
    r = await call('GET', '/api/positions', null, crossToken);
    const crossLive = r.data.open.find((p) => p.id === crossId);
    ok('cross liquidation price is 252 (margin 10 + Game 20 backing)', !!crossLive && crossLive.liquidationPricePkr === 252);
    await setXpPrice(250);
    r = await call('GET', '/api/positions', null, crossToken);
    const crossClosed = r.data.closed.find((p) => p.id === crossId);
    ok('cross liquidation: reason liquidation, P/L -30 XP (margin + Game lost)', !!crossClosed && crossClosed.closeReason === 'liquidation' && crossClosed.pnlXp === -30);
    const crossGame = await pool.query("SELECT game_xp FROM accounts WHERE email='cross@test.local'");
    ok('cross liquidation wipes the Game balance to 0', Number(crossGame.rows[0].game_xp) === 0);
    // Trade history lists every closed position with its reason.
    r = await call('GET', '/api/positions', null, saraToken);
    const reasons = r.data.closed.map((p) => p.closeReason);
    ok('trade history holds manual + tp + sl + liquidation closes', ['manual', 'tp', 'sl', 'liquidation'].every((x) => reasons.includes(x)));
    await setXpPrice(360);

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

    // 16. Workstream H: 24h stats, anti-phishing phrase, notifications,
    // leaderboard, FAQ / PWA.
    // (a) 24h XP stats: no samples -> nulls; seeded samples -> real math.
    await pool.query('DELETE FROM xp_prices');
    let st0 = await getXp24hStats(pool);
    ok('24h stats with no samples are null', st0.xp24hHigh === null && st0.xp24hLow === null && st0.xp24hChangePct === null && st0.xp24hSince === null && st0.xp24hSamples === 0 && st0.xp24hFull === false);
    await pool.query(
      `INSERT INTO xp_prices (price_pkr, sampled_at) VALUES
       (60, now() - interval '20 hours'), (70, now() - interval '10 hours'), (65, now() - interval '5 minutes')`
    );
    const st = await getXp24hStats(pool);
    ok('24h stats: high 70 / low 60 from real samples', st.xp24hHigh === 70 && st.xp24hLow === 60 && st.xp24hSamples === 3);
    ok('24h stats: change (65-60)/60 = +8.33%', st.xp24hChangePct === 8.33);
    ok('24h stats: honest label — not a full 24h, since ~20h ago', st.xp24hFull === false && st.xp24hSince !== null &&
      Date.now() - new Date(st.xp24hSince).getTime() > 19 * 60 * 60 * 1000 &&
      Date.now() - new Date(st.xp24hSince).getTime() < 21 * 60 * 60 * 1000);
    r = await call('GET', '/api/token-price');
    ok('token-price carries the 24h stats', r.status === 200 && r.data.xp24hHigh === 70 && r.data.xp24hLow === 60 && r.data.xp24hChangePct === 8.33 && r.data.xp24hFull === false && !!r.data.xp24hSince);

    // (b) Anti-phishing phrase: set (PIN-verified), shown in /me, printed
    // in every OTP email; no phrase yet -> the email says so plainly.
    r = await call('POST', '/api/register', {
      name: 'Fish Test', email: 'fish@test.local', phone: '03000000007', pin: '2222',
      referralCode: 'EXP-6CV2E3', channel: 'email',
    });
    ok('fish registered on email channel', r.status === 200 && r.data.emailSent === true);
    const fishRegMail = sentEmails.filter((m) => m.to === 'fish@test.local' && m.purpose === 'register');
    ok('register email says no security phrase is set yet', fishRegMail.length === 1 &&
      fishRegMail[0].text.includes('not set a security phrase') && !fishRegMail[0].text.includes('Your security phrase:'));
    const fishCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='fish@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'fish@test.local', code: fishCode });
    ok('fish verified', r.status === 200 && r.data.verified === true);
    r = await call('POST', '/api/login', { email: 'fish@test.local', pin: '2222' });
    ok('fish login works', r.status === 200 && !!r.data.token);
    const fishToken = r.data.token;
    r = await call('POST', '/api/anti-phishing', { pin: '9999', phrase: 'Green Tiger 9' }, fishToken);
    ok('anti-phishing with wrong PIN rejected', r.status === 401 && r.data.error === 'wrong_pin');
    r = await call('POST', '/api/anti-phishing', { pin: '2222', phrase: 'ab' }, fishToken);
    ok('anti-phishing phrase too short rejected', r.status === 400 && r.data.error === 'phrase_invalid');
    r = await call('POST', '/api/anti-phishing', { pin: '2222', phrase: 'Green Tiger 9' }, fishToken);
    ok('anti-phishing phrase saved', r.status === 200 && r.data.phrase === 'Green Tiger 9');
    r = await call('GET', '/api/me', null, fishToken);
    ok('me returns the current security phrase', r.status === 200 && r.data.antiPhishingCode === 'Green Tiger 9');
    r = await call('POST', '/api/anti-phishing', { pin: '2222', phrase: 'Green Tiger 9' });
    ok('anti-phishing requires login', r.status === 401);
    // Fund fish, move to Cash, withdraw: the withdrawal OTP email must
    // carry the phrase.
    r = await call('POST', '/api/owner/issue-tokens', { email: 'fish@test.local', amount: 100, wallet: 'atm', note: 'fish test' }, ownerToken);
    ok('owner issued 100 XP to fish', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/move-to-cash', { amount: 30, pin: '2222' }, fishToken);
    ok('fish moves 30 XP to Cash (15 fee)', r.status === 200 && r.data.atmAfter === 55 && r.data.cashAfter === 30);
    const FISH_WALLET = '0x7777777777777777777777777777777777777777';
    r = await call('POST', '/api/withdraw', { walletAddress: FISH_WALLET, amount: 30, pin: '2222' }, fishToken);
    ok('fish withdrawal awaits member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp' && r.data.emailSent === true);
    const fishWdMail = sentEmails.filter((m) => m.to === 'fish@test.local' && m.purpose === 'withdrawal');
    ok('withdrawal OTP email prints the security phrase', fishWdMail.length === 1 &&
      fishWdMail[0].text.includes('Your security phrase: Green Tiger 9') && fishWdMail[0].text.includes('NOT from us'));
    const fishWCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='fish@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'fish@test.local', code: fishWCode }, fishToken);
    ok('fish withdrawal placed as pending', r.status === 200 && r.data.status === 'pending');
    const fishWd = await pool.query(
      "SELECT id FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='fish@test.local') ORDER BY id DESC LIMIT 1"
    );
    r = await call('POST', '/api/owner/reject-withdrawal', { withdrawalId: fishWd.rows[0].id }, ownerToken);
    ok('owner rejects fish withdrawal', r.status === 200 && r.data.status === 'rejected');
    const fishRejLed = await pool.query(
      `SELECT kind, amount FROM token_ledger WHERE account_id = (SELECT id FROM accounts WHERE email='fish@test.local')
       AND kind = 'withdrawal_rejected'`
    );
    ok('rejection is written to the ledger (feeds notifications)', fishRejLed.rows.length === 1 && Number(fishRejLed.rows[0].amount) === 0);
    r = await call('GET', '/api/notifications', null, fishToken);
    const fishNotifs = r.data.notifications.map((n) => n.kind);
    ok('fish feed has withdrawal_rejected + issue, no move_to_cash', r.status === 200 &&
      fishNotifs.includes('withdrawal_rejected') && fishNotifs.includes('issue') && !fishNotifs.includes('move_to_cash'));
    // Clearing the phrase works too.
    r = await call('POST', '/api/anti-phishing', { pin: '2222', phrase: '' }, fishToken);
    ok('empty phrase clears the security phrase', r.status === 200 && r.data.phrase === null);
    r = await call('GET', '/api/me', null, fishToken);
    ok('me shows no phrase after clearing', r.data.antiPhishingCode === null);

    // (c) Notifications feed (Sara): derived from the ledger, newest
    // first, seen/unseen tracking.
    r = await call('GET', '/api/notifications', null, saraToken);
    ok('notifications feed loads', r.status === 200 && Array.isArray(r.data.notifications));
    const saraKinds = r.data.notifications.map((n) => n.kind);
    ok('Sara feed has issue + withdrawal_sent + position_close + liquidation', ['issue', 'withdrawal_sent', 'position_close', 'position_liquidated'].every((k) => saraKinds.includes(k)));
    ok('feed excludes non-event kinds (wheel, move_to_cash, position_open)', !saraKinds.some((k) => ['wheel_bet', 'wheel_win', 'move_to_cash', 'move_fee', 'position_open', 'codebreaker_bet'].includes(k)));
    ok('feed has exactly Sara\u2019s 9 event rows (2 issue + 1 withdrawal + 5 closes + 1 liquidation)', r.data.notifications.length === 9);
    ok('newest first', r.data.notifications.every((n, i, arr) => i === 0 || new Date(arr[i - 1].createdAt) >= new Date(n.createdAt)));
    ok('every item has id/kind/title/text/createdAt/seen', r.data.notifications.every((n) => n.id && n.kind && n.title && typeof n.text === 'string' && n.createdAt && typeof n.seen === 'boolean'));
    ok('all unseen before any mark-seen', r.data.unseenCount === r.data.notifications.length && r.data.notifications.every((n) => n.seen === false));
    r = await call('POST', '/api/notifications/seen', {}, saraToken);
    ok('mark all seen works', r.status === 200);
    r = await call('GET', '/api/notifications', null, saraToken);
    ok('after mark-seen nothing is unseen', r.data.unseenCount === 0 && r.data.notifications.every((n) => n.seen === true));
    r = await call('GET', '/api/notifications');
    ok('notifications require login', r.status === 401);

    // (d) Leaderboard (public): Ali 15 referrals, Sara 60 XP traded.
    r = await call('GET', '/api/leaderboard');
    ok('leaderboard is public', r.status === 200 && Array.isArray(r.data.referrers) && Array.isArray(r.data.traders));
    ok('top referrer is Ali with 15 verified referrals', r.data.referrers[0].rank === 1 && r.data.referrers[0].name === 'Ali Test' && r.data.referrers[0].count === 15);
    const rootLb = r.data.referrers.find((x) => x.name === 'ABC');
    ok('root account shows 4 verified referrals (Ali, Sara, Tag, Fish)', !!rootLb && rootLb.count === 4);
    ok('top trader is Sara with 60 XP closed volume', r.data.traders[0].rank === 1 && r.data.traders[0].name === 'Sara Test' && r.data.traders[0].volumeXp === 60);
    ok('ranks are 1-based and sequential', r.data.referrers.every((x, i) => x.rank === i + 1) && r.data.traders.every((x, i) => x.rank === i + 1));
    ok('leaderboard leaks no emails', !JSON.stringify(r.data).includes('@test.local'));

    // (e) Landing additions + PWA: leaderboard, FAQ, bell, manifest, icons.
    const home2 = await (await fetch(base + '/')).text();
    ok('landing has the leaderboard section', home2.includes('id="leaderboard"') && home2.includes('Top Referrers') && home2.includes('Top Traders') && home2.includes('id="lbReferrers"') && home2.includes('id="lbTraders"'));
    ok('landing has the FAQ section', home2.includes('id="faq"') && home2.includes('How do I withdraw?') && home2.includes('What is the Code Breaker?') && home2.includes('security phrase'));
    ok('landing has the notifications bell + dropdown panel (no nav tab)', home2.includes('id="notifBellBtn"') && home2.includes('id="notifCount"') && home2.includes('id="notifPanel"') && home2.includes('id="notifList"') && home2.includes('id="notifSeenBtn"') && !home2.includes('id="notifNavBtn"') && !home2.includes('id="view-notifications"') && !home2.includes('data-view="notifications"'));
    ok('landing has the 24h stat + anti-phishing form', home2.includes('id="homeXp24h"') && home2.includes('id="tXp24hHL"') && home2.includes('id="tXp24h"') && home2.includes('id="apPhrase"') && home2.includes('id="apCurrent"'));
    ok('landing links the PWA manifest + theme color', home2.includes('rel="manifest"') && home2.includes('/manifest.json') && home2.includes('theme-color'));
    const maniRes = await fetch(base + '/manifest.json');
    const mani = await maniRes.json();
    ok('manifest serves 200 with the right name + icons', maniRes.status === 200 && mani.name === 'Expense Investment' && mani.short_name === 'Expense' &&
      mani.icons.some((i) => i.sizes === '192x192') && mani.icons.some((i) => i.sizes === '512x512'));
    const icon512 = await fetch(base + '/icon-512.png');
    ok('icon-512.png serves 200 as an image', icon512.status === 200 && (icon512.headers.get('content-type') || '').startsWith('image/'));
    const icon192 = await fetch(base + '/icon-192.png');
    ok('icon-192.png serves 200 as an image', icon192.status === 200 && (icon192.headers.get('content-type') || '').startsWith('image/'));

    // 17. Owner overview loads with all sections.
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    ok('owner overview loads', r.status === 200 && Array.isArray(r.data.accounts) && r.data.accounts.length >= 17);

    // 18. PKR -> USDT tracker + profit distribution.
    // (a) Fresh verified members with known balances: A 100 ATM, B 50
    // ATM, C zero (skipped by profit). Approved purchases for the
    // investment basis: A 200 XP, B none.
    for (const [nm, em] of [['Prof A', 'profa@test.local'], ['Prof B', 'profb@test.local'], ['Prof C', 'profc@test.local']]) {
      r = await call('POST', '/api/owner/create-account', { name: nm, email: em, phone: '03000000011', pin: '2222' }, ownerToken);
      ok('profit test member created: ' + nm, r.status === 200);
    }
    r = await call('POST', '/api/owner/issue-tokens', { email: 'profa@test.local', amount: 100, wallet: 'atm', note: 'profit test' }, ownerToken);
    ok('issued 100 XP to A', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'profb@test.local', amount: 50, wallet: 'atm', note: 'profit test' }, ownerToken);
    ok('issued 50 XP to B', r.status === 200 && r.data.balanceAfter === 50);
    await pool.query(
      `INSERT INTO token_purchases (account_id, amount_xp, amount_pkr, method, receipt_ref, status, decided_at)
       VALUES ((SELECT id FROM accounts WHERE email='profa@test.local'), 200, 13294, 'jazzcash', 'PROFIT-TEST', 'approved', now())`
    );
    r = await call('POST', '/api/login', { email: 'profa@test.local', pin: '2222' });
    ok('member A login works', r.status === 200 && !!r.data.token);
    const profAToken = r.data.token;

    // (b) Profit preview, balance basis: the preview is global (all
    // verified, active members with a balance), so the expected values
    // are computed from the DB the same way the server computes them.
    const balRows = await pool.query(`SELECT atm_xp, cash_xp FROM accounts WHERE verified = TRUE AND status = 'active'`);
    let expBalCount = 0, expBalTotal = 0;
    for (const a of balRows.rows) {
      const base = Math.round((Number(a.atm_xp) + Number(a.cash_xp)) * 100) / 100;
      if (base <= 0) continue;
      const profit = Math.round((base * 10 / 100) * 100) / 100;
      if (profit <= 0) continue;
      expBalCount++;
      expBalTotal = Math.round((expBalTotal + profit) * 100) / 100;
    }
    ok('balance preview has members to pay (incl. A and B)', expBalCount >= 2 && expBalTotal >= 15);
    r = await call('GET', '/api/owner/profit-preview?percentage=10&basis=balance', null, ownerToken);
    ok('profit preview (balance, 10%) matches the DB', r.status === 200 && r.data.count === expBalCount && r.data.totalXp === expBalTotal);
    // (c) Profit preview, investment basis: expected values from the DB.
    const invRows = await pool.query(
      `SELECT a.id, COALESCE(SUM(p.amount_xp),0) AS invested FROM accounts a
       LEFT JOIN token_purchases p ON p.account_id = a.id AND p.status = 'approved'
       WHERE a.verified = TRUE AND a.status = 'active' GROUP BY a.id`
    );
    let expInvCount = 0, expInvTotal = 0;
    for (const a of invRows.rows) {
      const base = Number(a.invested);
      if (base <= 0) continue;
      const profit = Math.round((base * 10 / 100) * 100) / 100;
      if (profit <= 0) continue;
      expInvCount++;
      expInvTotal = Math.round((expInvTotal + profit) * 100) / 100;
    }
    ok('investment preview includes A (200 XP -> 20)', expInvCount >= 1 && expInvTotal >= 20);
    r = await call('GET', '/api/owner/profit-preview?percentage=10&basis=investment', null, ownerToken);
    ok('profit preview (investment, 10%) matches the DB', r.status === 200 && r.data.count === expInvCount && r.data.totalXp === expInvTotal);
    // (d) Preview validation + owner-only.
    r = await call('GET', '/api/owner/profit-preview?percentage=0&basis=balance', null, ownerToken);
    ok('profit preview rejects 0%', r.status === 400 && r.data.error === 'percentage_invalid');
    r = await call('GET', '/api/owner/profit-preview?percentage=150&basis=balance', null, ownerToken);
    ok('profit preview rejects >100%', r.status === 400 && r.data.error === 'percentage_invalid');
    r = await call('GET', '/api/owner/profit-preview?percentage=10&basis=wrong', null, ownerToken);
    ok('profit preview rejects bad basis', r.status === 400 && r.data.error === 'basis_invalid');
    r = await call('GET', '/api/owner/profit-preview?percentage=10&basis=balance');
    ok('profit preview requires owner login', r.status === 401);
    r = await call('GET', '/api/owner/profit-preview?percentage=10&basis=balance', null, saraToken);
    ok('profit preview rejects a member token', r.status === 403 && r.data.error === 'owner_forbidden');

    // (e) Distribute, balance basis 10%, note 'Dec 2026': every eligible
    // member is credited; A gets exactly 10 Cash (100 XP * 10%).
    r = await call('POST', '/api/owner/distribute-profit', { percentage: 10, basis: 'balance', note: 'Dec 2026' }, ownerToken);
    ok('profit distributed matches the balance preview', r.status === 200 && r.data.distributedCount === expBalCount && r.data.totalXp === expBalTotal);
    r = await call('GET', '/api/me', null, profAToken);
    ok('A cash credited with 10 XP profit', r.status === 200 && r.data.account.cashXp === 10);
    const profRows = await pool.query(
      `SELECT amount, note FROM token_ledger WHERE kind = 'profit_share'
       AND account_id = (SELECT id FROM accounts WHERE email='profa@test.local')
       ORDER BY created_at DESC, id DESC LIMIT 1`
    );
    ok("A's profit_share ledger row names the period", profRows.rows.length === 1 && Number(profRows.rows[0].amount) === 10 && profRows.rows[0].note.includes('Dec 2026'));
    r = await call('GET', '/api/notifications', null, profAToken);
    ok('member notifications show Profit share', r.status === 200 && r.data.notifications.some((n) => n.kind === 'profit_share' && n.title === 'Profit share'));

    // (f) Distribute, investment basis 10%: every member with approved
    // purchases is credited; A gets exactly 20 more Cash (200 XP * 10%).
    r = await call('POST', '/api/owner/distribute-profit', { percentage: 10, basis: 'investment', note: 'Dec 2026' }, ownerToken);
    ok('investment-basis distribution matches its preview', r.status === 200 && r.data.distributedCount === expInvCount && r.data.totalXp === expInvTotal);
    r = await call('GET', '/api/me', null, profAToken);
    ok('A cash is now 30 XP after both distributions', r.status === 200 && r.data.account.cashXp === 30);
    r = await call('POST', '/api/owner/distribute-profit', { percentage: 0, basis: 'balance', note: 'x' }, ownerToken);
    ok('distribute rejects 0%', r.status === 400 && r.data.error === 'percentage_invalid');

    // (g) Conversion record + list + validation + owner-only.
    r = await call('POST', '/api/owner/pkr-usdt', { pkrAmount: 29000, usdtAmount: 100, rate: 290, exchange: 'binance', reference: 'P2P-001' }, ownerToken);
    ok('conversion recorded', r.status === 200 && !!r.data.id);
    r = await call('GET', '/api/owner/pkr-usdt', null, ownerToken);
    ok('conversion list returns the record', r.status === 200 && r.data.conversions.some((x) => x.reference === 'P2P-001' && Number(x.usdt_amount) === 100 && x.exchange === 'binance'));
    r = await call('POST', '/api/owner/pkr-usdt', { pkrAmount: 29000, usdtAmount: 100, rate: 290, exchange: 'other', reference: 'X' }, ownerToken);
    ok('conversion rejects bad exchange', r.status === 400 && r.data.error === 'exchange_invalid');
    r = await call('POST', '/api/owner/pkr-usdt', { pkrAmount: 0, usdtAmount: 100, rate: 290, exchange: 'bitget', reference: 'X' }, ownerToken);
    ok('conversion rejects zero PKR', r.status === 400 && r.data.error === 'pkr_amount_invalid');
    r = await call('GET', '/api/owner/pkr-usdt');
    ok('conversion list requires owner login', r.status === 401);

    // (h) Today's PKR received: approve a purchase, then the overview
    // reports it (PKT day boundary, decided_at = now).
    const purIns = await pool.query(
      `INSERT INTO token_purchases (account_id, amount_xp, amount_pkr, method, receipt_ref, status)
       VALUES ((SELECT id FROM accounts WHERE email='profa@test.local'), 10, 5000, 'jazzcash', 'PKR-TEST', 'pending') RETURNING id`
    );
    r = await call('POST', '/api/owner/approve-purchase', { purchaseId: purIns.rows[0].id, approve: true }, ownerToken);
    ok('test purchase approved', r.status === 200);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    ok('overview reports today PKR received', r.status === 200 && Number(r.data.todayPkrReceived) >= 5000);

    // (i) P2P rate endpoint: mocked Binance fetch (best = lowest buy
    // price) + stale fallback from the cache + never-crash with no cache.
    const realFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).includes('p2p.binance.com')) {
        return new Response(JSON.stringify({ code: '000000', data: [{ adv: { price: '293.50' } }, { adv: { price: '290.50' } }, { adv: { price: '295.00' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(url, opts);
    };
    r = await call('GET', '/api/p2p-rate');
    ok('p2p-rate returns the best (lowest) buy price', r.status === 200 && r.data.rate === 290.5 && r.data.stale === false);
    global.fetch = async (url, opts) => {
      if (String(url).includes('p2p.binance.com')) throw new Error('network down');
      return realFetch(url, opts);
    };
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES ('p2p', $1::jsonb, $2)
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
      [JSON.stringify({ rate: 289 }), tenMinAgo]
    );
    r = await call('GET', '/api/p2p-rate');
    ok('p2p-rate falls back to the cached rate flagged stale', r.status === 200 && r.data.rate === 289 && r.data.stale === true);
    await pool.query("DELETE FROM price_cache WHERE key = 'p2p'");
    r = await call('GET', '/api/p2p-rate');
    ok('p2p-rate never crashes: no cache + fetch down still 200', r.status === 200 && r.data.rate === null && r.data.stale === true);
    global.fetch = realFetch;

    // (j) New owner-panel elements are in the served HTML.
    const home3 = await (await fetch(base + '/')).text();
    ok('owner panel has PKR->USDT + profit sections', home3.includes('id="oTodayPkr"') && home3.includes('id="convPkr"') && home3.includes('id="convList"') && home3.includes('id="profitPct"') && home3.includes('id="profitPreviewBtn"') && home3.includes('id="profitDistBtn"') && home3.includes('id="buyUsdtEq"'));

    // 19. Owner wallets (Binance + Bitget USDT deposit addresses).
    // Fake test addresses only — never a real address in the repo.
    const evmBitget = '0x1111111111111111111111111111111111111111';
    const evmBinance = '0x2222222222222222222222222222222222222222';
    const tronBinance = 'T' + '1'.repeat(33);
    r = await call('GET', '/api/owner/wallets');
    ok('wallets require owner login', r.status === 401);
    r = await call('GET', '/api/owner/wallets', null, saraToken);
    ok('wallets reject a member token', r.status === 403 && r.data.error === 'owner_forbidden');
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: 'not-an-address' }, ownerToken);
    ok('wallets reject a non-address', r.status === 400 && r.data.error === 'address_invalid');
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: '0x123' }, ownerToken);
    ok('wallets reject a short 0x address', r.status === 400 && r.data.error === 'address_invalid');
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: evmBitget, bitgetNetwork: 'BEP20 (BNB Smart Chain)' }, ownerToken);
    ok('wallets save a Bitget EVM address + network', r.status === 200 && r.data.wallets.bitgetAddress === evmBitget && r.data.wallets.bitgetNetwork === 'BEP20 (BNB Smart Chain)');
    r = await call('GET', '/api/owner/wallets', null, ownerToken);
    ok('wallets round-trip: Bitget saved, Binance still empty', r.status === 200 && r.data.wallets.bitgetAddress === evmBitget && r.data.wallets.binanceAddress === null);
    r = await call('POST', '/api/owner/wallets', { binanceAddress: evmBinance }, ownerToken);
    ok('wallets partial update saves Binance', r.status === 200 && r.data.wallets.binanceAddress === evmBinance);
    r = await call('GET', '/api/owner/wallets', null, ownerToken);
    ok('wallets partial update keeps the Bitget address', r.status === 200 && r.data.wallets.bitgetAddress === evmBitget && r.data.wallets.binanceAddress === evmBinance);
    r = await call('POST', '/api/owner/wallets', { binanceAddress: tronBinance }, ownerToken);
    ok('wallets accept a TRON-style address', r.status === 200 && r.data.wallets.binanceAddress === tronBinance);
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: '' }, ownerToken);
    ok('wallets clear on empty string', r.status === 200 && r.data.wallets.bitgetAddress === null);
    r = await call('GET', '/api/owner/wallets', null, ownerToken);
    ok('clearing Bitget leaves Binance untouched', r.status === 200 && r.data.wallets.bitgetAddress === null && r.data.wallets.binanceAddress === tronBinance);
    r = await call('GET', '/api/me', null, saraToken);
    ok('member endpoints never leak owner wallet addresses', r.status === 200 && !JSON.stringify(r.data).includes(tronBinance));
    // 20. Buy XP with USDT (BEP20) to the owner's single Bitget address.
    // Fake test addresses/hashes only — never a real address in the repo.
    const usdtBitget = '0x3333333333333333333333333333333333333333';
    const usdtBinance = '0x4444444444444444444444444444444444444444';
    const usdtHash = '0x' + 'a'.repeat(64);
    const usdtHash2 = '0x' + 'b'.repeat(64);
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: '', bitgetNetwork: '' }, ownerToken);
    ok('usdt test starts clean: Bitget address + network cleared', r.status === 200 && r.data.wallets.bitgetAddress === null && r.data.wallets.bitgetNetwork === null);
    r = await call('GET', '/api/usdt-address');
    ok('usdt-address returns nulls when nothing is saved', r.status === 200 && r.data.address === null && r.data.network === null);
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'usdt', receiptRef: usdtHash }, saraToken);
    ok('usdt purchase rejected while no address is saved', r.status === 400 && r.data.error === 'usdt_address_not_set');
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: usdtBitget, bitgetNetwork: 'BEP20 (BNB Smart Chain)', binanceAddress: usdtBinance }, ownerToken);
    ok('usdt test wallets saved', r.status === 200 && r.data.wallets.bitgetAddress === usdtBitget);
    r = await call('GET', '/api/usdt-address');
    ok('usdt-address returns only the Bitget address + network', r.status === 200 && r.data.address === usdtBitget && r.data.network === 'BEP20 (BNB Smart Chain)' && !JSON.stringify(r.data).includes(usdtBinance) && Object.keys(r.data).sort().join(',') === 'address,network,ok');
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'usdt', receiptRef: 'not-a-hash' }, saraToken);
    ok('usdt purchase rejects a non-hash receipt', r.status === 400 && r.data.error === 'txn_hash_invalid');
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'usdt', receiptRef: '0x' + 'a'.repeat(63) }, saraToken);
    ok('usdt purchase rejects a short hash', r.status === 400 && r.data.error === 'txn_hash_invalid');
    r = await call('POST', '/api/token-purchase', { amountXp: 5, amountPkr: 0, method: 'usdt', receiptRef: usdtHash }, saraToken);
    ok('usdt purchase still needs min 10 XP', r.status === 400 && r.data.error === 'min_10_xp');
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 5000, method: 'jazzcash', receiptRef: 'JAZZ-1' }, saraToken);
    ok('PKR purchase method still works', r.status === 200 && !!r.data.purchaseId);
    // Re-seed deterministic prices for the USDT math: XP 368.21 PKR and a
    // fresh P2P rate 290.50 -> 100 XP x 368.21 / 290.50 = 126.75 USDT.
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('xp', '{"xpPkr":368.21,"xpUsdt":1.3333,"xpEur":1.2318}'::jsonb, now()),
       ('p2p', '{"rate":290.5}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'usdt', receiptRef: usdtHash }, saraToken);
    ok('usdt purchase created with the expected USDT amount', r.status === 200 && !!r.data.purchaseId && r.data.status === 'pending' && r.data.usdtAmount === 126.75);
    const usdtPurId = r.data.purchaseId;
    const usdtPur = await pool.query('SELECT * FROM token_purchases WHERE id = $1', [usdtPurId]);
    ok('usdt purchase row stores method + hash + 0 PKR + expected USDT', usdtPur.rows.length === 1 && usdtPur.rows[0].method === 'usdt' && usdtPur.rows[0].receipt_ref === usdtHash && Number(usdtPur.rows[0].amount_pkr) === 0 && Number(usdtPur.rows[0].amount_usdt) === 126.75);
    const saraAtmBefore = (await pool.query("SELECT atm_xp FROM accounts WHERE email='sara@test.local'")).rows[0].atm_xp;
    r = await call('POST', '/api/owner/approve-purchase', { purchaseId: usdtPurId, approve: true }, ownerToken);
    ok('usdt purchase approved', r.status === 200);
    const saraAtmAfter = (await pool.query("SELECT atm_xp FROM accounts WHERE email='sara@test.local'")).rows[0].atm_xp;
    // Rounded comparison: Sara's ATM already holds fractional XP from
    // earlier trading tests, so a raw float subtraction is not exact.
    ok('usdt approval issues XP to ATM', Math.round((Number(saraAtmAfter) - Number(saraAtmBefore)) * 100) / 100 === 100);
    r = await call('POST', '/api/token-purchase', { amountXp: 50, amountPkr: 0, method: 'usdt', receiptRef: usdtHash2 }, saraToken);
    ok('second usdt purchase created for the owner list', r.status === 200 && !!r.data.purchaseId);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const pendUsdt = (r.data.pendingPurchases || []).find((p) => p.receipt_ref === usdtHash2);
    ok('owner overview lists the usdt purchase with hash + expected USDT', r.status === 200 && !!pendUsdt && pendUsdt.method === 'usdt' && Number(pendUsdt.amount_usdt) === 63.38);
    r = await call('POST', '/api/owner/approve-purchase', { purchaseId: pendUsdt.id, approve: false }, ownerToken);
    ok('second usdt purchase rejected to clean up', r.status === 200);
    const home5 = await (await fetch(base + '/')).text();
    ok('buy form has the USDT (BEP20) option + box + warning, no hardcoded address', home5.includes('value="usdt"') && home5.includes('id="buyUsdtBox"') && home5.includes('id="buyUsdtCopy"') && home5.includes('id="buyUsdtAmt"') && home5.includes('Send ONLY USDT on the BEP20 network') && !/0x3333333333333333333333333333333333333333/.test(home5));
    // 21. Buy XP via PKR -> USDT (self-convert): the buyer converts PKR
    // to USDT himself on Binance/Bitget P2P (his own account, his own
    // PKR payment — the owner's PKR account and name are never
    // involved), then sends the USDT to the same single address. Same
    // purchase/approval path as 'usdt', stored as method 'pkr-usdt'.
    const pkrUsdtHash = '0x' + 'c'.repeat(64);
    const pkrUsdtHash2 = '0x' + 'd'.repeat(64);
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'pkr-usdt', receiptRef: 'not-a-hash' }, saraToken);
    ok('pkr-usdt purchase rejects a non-hash receipt', r.status === 400 && r.data.error === 'txn_hash_invalid');
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: '', bitgetNetwork: '' }, ownerToken);
    ok('pkr-usdt test starts clean: Bitget address cleared', r.status === 200 && r.data.wallets.bitgetAddress === null);
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'pkr-usdt', receiptRef: pkrUsdtHash }, saraToken);
    ok('pkr-usdt purchase rejected while no address is saved', r.status === 400 && r.data.error === 'usdt_address_not_set');
    r = await call('POST', '/api/owner/wallets', { bitgetAddress: usdtBitget, bitgetNetwork: 'BEP20 (BNB Smart Chain)' }, ownerToken);
    ok('pkr-usdt test wallets saved', r.status === 200 && r.data.wallets.bitgetAddress === usdtBitget);
    r = await call('POST', '/api/token-purchase', { amountXp: 100, amountPkr: 0, method: 'pkr-usdt', receiptRef: pkrUsdtHash }, saraToken);
    ok('pkr-usdt purchase created with the expected USDT amount', r.status === 200 && !!r.data.purchaseId && r.data.status === 'pending' && r.data.usdtAmount === 126.75);
    const pkrUsdtPurId = r.data.purchaseId;
    const pkrUsdtPur = await pool.query('SELECT * FROM token_purchases WHERE id = $1', [pkrUsdtPurId]);
    ok('pkr-usdt purchase row stores method + hash + 0 PKR + expected USDT', pkrUsdtPur.rows.length === 1 && pkrUsdtPur.rows[0].method === 'pkr-usdt' && pkrUsdtPur.rows[0].receipt_ref === pkrUsdtHash && Number(pkrUsdtPur.rows[0].amount_pkr) === 0 && Number(pkrUsdtPur.rows[0].amount_usdt) === 126.75);
    const saraAtmBefore2 = (await pool.query("SELECT atm_xp FROM accounts WHERE email='sara@test.local'")).rows[0].atm_xp;
    r = await call('POST', '/api/owner/approve-purchase', { purchaseId: pkrUsdtPurId, approve: true }, ownerToken);
    ok('pkr-usdt purchase approved', r.status === 200);
    const saraAtmAfter2 = (await pool.query("SELECT atm_xp FROM accounts WHERE email='sara@test.local'")).rows[0].atm_xp;
    ok('pkr-usdt approval issues XP to ATM', Math.round((Number(saraAtmAfter2) - Number(saraAtmBefore2)) * 100) / 100 === 100);
    r = await call('POST', '/api/token-purchase', { amountXp: 50, amountPkr: 0, method: 'pkr-usdt', receiptRef: pkrUsdtHash2 }, saraToken);
    ok('second pkr-usdt purchase created for the owner list', r.status === 200 && !!r.data.purchaseId);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const pendPkrUsdt = (r.data.pendingPurchases || []).find((p) => p.receipt_ref === pkrUsdtHash2);
    ok('owner overview lists the pkr-usdt purchase distinctly with hash + expected USDT', r.status === 200 && !!pendPkrUsdt && pendPkrUsdt.method === 'pkr-usdt' && Number(pendPkrUsdt.amount_usdt) === 63.38);
    r = await call('POST', '/api/owner/approve-purchase', { purchaseId: pendPkrUsdt.id, approve: false }, ownerToken);
    ok('second pkr-usdt purchase rejected to clean up', r.status === 200);
    const home6 = await (await fetch(base + '/')).text();
    ok('buy form has the PKR -> USDT self-convert option + Urdu guide + verified Binance P2P link, no Bitget P2P link', home6.includes('value="pkr-usdt"') && home6.includes('id="buyPkrUsdtBox"') && home6.includes('APNA account banayein') && home6.includes('P2P → Buy USDT') && home6.includes('https://p2p.binance.com/en/trade/buy/USDT?fiat=PKR') && !home6.includes('bitget.com/p2p'));
    // 22. Withdrawals go to the member's Binance account (BEP20): the
    // screen says so, the destination field is labelled as the Binance
    // BEP20 deposit address with the copy-from-Binance helper, and the
    // address must be a valid EVM address (0x + 40 hex) — a TRC20
    // address cannot receive USDT on BEP20, so it is rejected rather
    // than risking lost funds. Nothing else about withdrawals changes.
    const wdEvm = '0x8888888888888888888888888888888888888888';
    const wdTrc = 'T' + '9'.repeat(33);
    ok('withdraw screen says the payout goes to the member Binance account, labels the BEP20 field + helper', home6.includes('Your withdrawal will be sent to your Binance account in USDT.') && home6.includes('Your Binance USDT deposit address (BEP20 network)') && home6.includes('Binance app → Deposit → USDT → Network BEP20 → copy the address.'));
    r = await call('POST', '/api/payout-accounts', { method: 'wallet', number: wdTrc, pin: '4444' }, saraToken);
    ok('payout account rejects a TRC20 address (BEP20 only)', r.status === 400 && r.data.error === 'wallet_address_invalid');
    r = await call('POST', '/api/payout-accounts', { method: 'wallet', number: '0x123', pin: '4444' }, saraToken);
    ok('payout account rejects a short 0x address', r.status === 400 && r.data.error === 'wallet_address_invalid');
    r = await call('POST', '/api/payout-accounts', { method: 'wallet', number: wdEvm, pin: '4444' }, saraToken);
    ok('payout account accepts a valid BEP20 address', r.status === 200 && !!r.data.payoutAccount);
    const wdPaId = r.data.payoutAccount.id;
    // Fish never changed his PIN, so no 24h lock applies — the address
    // check (which runs before the Cash check) is what must reject this.
    r = await call('POST', '/api/withdraw', { walletAddress: wdTrc, amount: 30, pin: '2222' }, fishToken);
    ok('withdraw rejects a TRC20 address (BEP20 only)', r.status === 400 && r.data.error === 'wallet_address_invalid');
    r = await call('DELETE', '/api/payout-accounts/' + wdPaId, null, saraToken);
    ok('BEP20 payout account deleted to clean up', r.status === 200);

    // 23. Direct ATM withdrawal fee is 15 XP, not dollars (owner correction
    // 2026-12-06). The math already charged 15 XP; only the labels said
    // the fee was dollars. A fresh member proves the math end to end: Cash is debited
    // amount + 15 XP, the root ATM is credited amount + 15 XP, and the
    // ledger note reads "15 XP fee".
    const DIRECT_WALLET = '0x9999999999999999999999999999999999999999';
    r = await call('POST', '/api/register', {
      name: 'Direct Test', email: 'direct@test.local', phone: '03000000009', pin: '2222',
      referralCode: 'EXP-6CV2E3', channel: 'sms',
    });
    ok('direct-fee member registered', r.status === 200 && !!r.data.accountId);
    const directCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='direct@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'direct@test.local', code: directCode });
    ok('direct-fee member verified', r.status === 200 && r.data.verified === true);
    r = await call('POST', '/api/login', { email: 'direct@test.local', pin: '2222' });
    ok('direct-fee member login works', r.status === 200 && !!r.data.token);
    const directToken = r.data.token;
    r = await call('POST', '/api/owner/issue-tokens', { email: 'direct@test.local', amount: 100, wallet: 'atm', note: 'direct fee test' }, ownerToken);
    ok('owner issued 100 XP to direct member ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/move-to-cash', { amount: 45, pin: '2222' }, directToken);
    ok('direct member moves 45 XP to Cash (one-time 15 XP fee)', r.status === 200 && r.data.feeCharged === 15 && r.data.atmAfter === 40 && r.data.cashAfter === 45);
    r = await call('POST', '/api/withdraw', { walletAddress: DIRECT_WALLET, amount: 30, pin: '2222' }, directToken);
    ok('direct withdrawal request created awaiting member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp');
    const directWCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='direct@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'direct@test.local', code: directWCode }, directToken);
    ok('direct member OTP places withdrawal as pending', r.status === 200 && r.data.status === 'pending');
    const directWd = await pool.query(
      "SELECT id FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='direct@test.local') ORDER BY id DESC LIMIT 1"
    );
    const rootAtmBeforeDirect = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: directWd.rows[0].id, directAtm: true }, ownerToken);
    ok('direct ATM approval sends with a 15 XP fee (not dollars)', r.status === 200 && r.data.status === 'sent' && r.data.directFeeXp === 15 && r.data.feeXp === 0.2 && r.data.netXp === 29.8 && r.data.amountUsd === 39.74);
    const directCash = await pool.query("SELECT cash_xp FROM accounts WHERE email='direct@test.local'");
    ok('direct member Cash debited amount + 15 XP fee (45 - 30 - 15 = 0)', Number(directCash.rows[0].cash_xp) === 0);
    const rootAtmAfterDirect = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    ok('root ATM credited amount + 15 XP fee', rootAtmAfterDirect === rootAtmBeforeDirect + 45);
    const directNote = await pool.query(
      "SELECT note FROM token_ledger WHERE account_id = (SELECT id FROM accounts WHERE email='direct@test.local') AND kind = 'withdrawal_sent' ORDER BY id DESC LIMIT 1"
    );
    ok('ledger note says "15 XP fee"', directNote.rows[0].note.includes('(direct ATM, 15 XP fee)'));
    const directFeeRow = await pool.query(
      "SELECT amount FROM token_ledger WHERE account_id = (SELECT id FROM accounts WHERE email='direct@test.local') AND kind = 'withdrawal_fee' AND amount = -15 ORDER BY id DESC LIMIT 1"
    );
    ok('direct 15 XP fee written to the ledger', directFeeRow.rows.length === 1);
    const home7 = await (await fetch(base + '/')).text();
    ok('withdraw text says 15 XP fee', home7.includes('Direct ATM withdrawal carries a 15 XP fee.'));
    const appJs7 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('owner checkbox says "Direct ATM (15 XP fee)"', appJs7.includes('Direct ATM (15 XP fee)'));

    // 24. Landing hero redesign (owner order 2026-12-06): the headline must
    // state what members actually get, the arrow must follow the real 24h
    // change (never a fixed decoration), the hero background is a live
    // BTC/Gold trading scene (real Binance candles + real volume), and the
    // games play as labelled previews on the front page.
    // (a) XP candles are plain OHLC only — the old sample-count field is gone.
    await pool.query('DELETE FROM xp_prices');
    await pool.query(
      `INSERT INTO xp_prices (price_pkr, sampled_at) VALUES
       (60, '2026-12-06T00:01:00Z'), (62, '2026-12-06T00:05:00Z'), (61, '2026-12-06T00:10:00Z'),
       (63, '2026-12-06T00:16:00Z'), (65, '2026-12-06T00:20:00Z')`
    );
    r = await call('GET', '/api/xp-candles?timeframe=15m');
    const cA24 = r.data.candles.find((c) => c.t === Date.parse('2026-12-06T00:00:00Z'));
    const cB24 = r.data.candles.find((c) => c.t === Date.parse('2026-12-06T00:15:00Z'));
    ok('xp candles are plain OHLC (no sample-count field)', r.status === 200 && !!cA24 && cA24.n === undefined && !!cB24 && cB24.n === undefined);
    ok('candle OHLC unchanged', cA24.o === 60 && cA24.h === 62 && cA24.l === 60 && cA24.c === 61);
    // (b) Served landing HTML.
    const home8 = await (await fetch(base + '/')).text();
    ok('hero headline states what members get', home8.includes('Trade XP. Earn Profit.') && home8.includes('Withdraw in USDT.'));
    ok('old motivational headline is gone', !home8.includes('Grow Your XP') && !home8.includes('Earn Real Rewards') && !home8.includes('watch the market climb'));
    ok('hero has the live 24h change badge + Start earning button', home8.includes('id="heroChangeBadge"') && home8.includes('id="startEarningBtn"') && home8.includes('Start earning'));
    ok('hero has the BTC/Gold toggle + live-market caption', home8.includes('id="heroBtcBtn"') && home8.includes('id="heroGoldBtn"') && home8.includes('id="marketNote"') && home8.includes('Live BTC and Gold candles from Binance') && home8.includes('real Binance trading volume'));
    ok('hero shows no PKR price label', !home8.includes('XP price (PKR)') && !home8.includes('Remaining (PKR)') && !home8.includes('Take-Profit price (PKR') && !home8.includes('Stop-Loss price (PKR') && !home8.includes('Total Remaining (PKR)'));
    ok('landing has the live game previews', home8.includes('id="gamePreviews"') && home8.includes('id="tradePreviewChart"') && home8.includes('id="cbPreview"') && home8.includes('PREVIEW') && home8.includes('login to play for real XP') && home8.includes('login to trade for real'));
    // (c) Frontend logic: live arrow, market scene, previews, demo labelling.
    const appJs8 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('hero arrow follows the real 24h change (no fixed rising arrow)', !appJs8.includes('Rising green arrow') && !appJs8.includes('rising green arrow') && appJs8.includes('heroChange()') && appJs8.includes('xp24hChangePct') && appJs8.includes("dir: up ? 'up' : 'down'") && appJs8.includes('chg === 0'));
    ok('hero scene fetches real BTC/Gold klines with HD canvas', appJs8.includes('/api/market-candles?symbol=') && appJs8.includes('PAXGUSDT') && appJs8.includes('BTCUSDT') && appJs8.includes('fitCanvas') && appJs8.includes('devicePixelRatio') && appJs8.includes('loadMarketCandles') && appJs8.includes('setHeroAsset'));
    ok('hero chart draws real volume bars (not sample counts)', appJs8.includes('Real Binance volume bars') && !appJs8.includes('Activity bars') && !appJs8.includes('c.n || 1'));
    ok('landing price is USDT only, terminal chart label matches', appJs8.includes('formatXpPriceLanding') && appJs8.includes("fmtUsdt4(xp.xpUsdt) + ' USDT'") && !appJs8.includes('fmtEur(') && appJs8.includes('const pair = formatXpPriceLanding(xp);') && appJs8.includes("$('homeXpPrice').textContent = pair;") && appJs8.includes('formatXpPriceLanding(state.xp)') && !appJs8.includes('formatXpPrice(state.xp)') && appJs8.includes("$('tXpPrice').textContent = formatXpPriceLanding(xp);") && !appJs8.includes('function formatXpPrice(') && !appJs8.includes("fmtBtc(xp.xpBtc)"));
    const stylesCss8 = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('landing price stays on one line (nowrap + full-width stat on phones)', stylesCss8.includes('#xpPriceText { white-space: nowrap; }') && stylesCss8.includes('.hero-card .stat b.xp { color: #ffe066; white-space: nowrap; font-size: 16px; }') && stylesCss8.includes('.hero-card .stat:first-child { grid-column: 1 / -1; }') && stylesCss8.includes('grid-template-columns: 1.6fr 1fr 1fr 1fr;') && stylesCss8.includes('#tXpPrice { white-space: nowrap; }') && stylesCss8.includes('white-space: nowrap'));
    ok('no PKR in any price display (frontend)', !appJs8.includes("'1 XP = ' + fmt(xp.xpPkr)") && !appJs8.includes("fmt(xp.xpPkr) + ' PKR'") && !appJs8.includes("fmt(xp.xp24hHigh) + ' / ' + fmt(xp.xp24hLow) + ' PKR'") && !appJs8.includes("'Live XP price: ' + fmt(price) + ' PKR'"));
    ok('code breaker preview is a labelled scripted demo', appJs8.includes('Demo secret 4729') && appJs8.includes('scripted preview, no XP involved'));
    ok('terminal chart axis is USDT', appJs8.includes('axisUsdt') && appJs8.includes('Chart prices in USDT'));

    // 25. Live BTC / Gold market candles (owner order 2026-12-06): the
    // hero scene shows real Binance klines, never fabricated candles.
    // (a) Pure kline parser, on a fixed Binance payload.
    const kl = parseKlines([
      [1796550300000, '44243.51000000', '44801.90000000', '44243.51000000', '44623.43000000', '799.53064000', 1796551199999, '35624268.96', 89887, '466.91', '20804280.94', '0'],
      [1796551200000, '44625.27000000', '44862.00000000', '44594.43000000', '44744.57000000', '227.46747000', 1796552099999, '10181064.00', 50000, '100.00', '4000000.00', '0'],
      'junk', [1, 2],
    ]);
    ok('parseKlines maps Binance klines to OHLCV', kl.length === 2 && kl[0].t === 1796550300000 && kl[0].o === 44243.51 && kl[0].h === 44801.9 && kl[0].l === 44243.51 && kl[0].c === 44623.43 && kl[0].v === 799.5306 && kl[1].c === 44744.57);
    ok('parseKlines skips malformed rows', parseKlines('nope').length === 0 && parseKlines(null).length === 0);
    // (b) Endpoint: BTC klines (live here via the public market-data
    // endpoint; a graceful empty list if the source is ever down).
    r = await call('GET', '/api/market-candles?symbol=BTCUSDT');
    ok('market-candles BTC returns 200 + candle shape', r.status === 200 && r.data.ok === true && r.data.symbol === 'BTCUSDT' && r.data.mode === 'candles' && Array.isArray(r.data.candles));
    if (r.data.candles.length) {
      const k0 = r.data.candles[0];
      ok('BTC candle rows are numeric OHLCV', [k0.t, k0.o, k0.h, k0.l, k0.c, k0.v].every(Number.isFinite) && k0.h >= k0.l);
      console.log('      live BTC candles: ' + r.data.candles.length + ' (stale=' + r.data.stale + ', last close ' + r.data.candles[r.data.candles.length - 1].c + ')');
    }
    r = await call('GET', '/api/market-candles?symbol=PAXGUSDT');
    ok('market-candles Gold returns 200 + candles or line', r.status === 200 && r.data.ok === true && r.data.symbol === 'PAXGUSDT' && (r.data.mode === 'candles' || r.data.mode === 'line'));
    if (r.data.mode === 'candles' && r.data.candles.length) {
      console.log('      live PAXG candles: ' + r.data.candles.length + ' (stale=' + r.data.stale + ', last close ' + r.data.candles[r.data.candles.length - 1].c + ')');
    }
    r = await call('GET', '/api/market-candles?symbol=ETHUSDT');
    ok('market-candles rejects other symbols', r.status === 400 && r.data.error === 'symbol_invalid');
    // (c) Gold line fallback: sampled gold prices, never fabricated.
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('gold-line', '{"prices":[{"t":1765000000000,"p":3795.15}]}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    const gl = await getGoldLine(getPool());
    ok('gold line returns sampled prices + a live price', gl.mode === 'line' && Array.isArray(gl.prices) && gl.prices.length >= 1 && gl.price > 0);

    // 26. XP price in USDT only everywhere (landing + terminal chart
    // label), never PKR (owner orders 2026-12-06). Internal PKR math is
    // changed. The formula itself lives in src/prices.js + the docs —
    // its currency name never appears on the site.
    // (a) Pure rate math: 5 units of the peg currency.
    const rv = xpValuesFromRates({ USD: 0.266667, EUR: 0.24636, PKR: 73.642781 });
    ok('rate math: 5 units -> 368.21 PKR / 1.3333 USDT / 1.2318 EUR', rv.xpPkr === 368.21 && rv.xpUsdt === 1.3333 && rv.xpEur === 1.2318);
    ok('rate math: missing rates -> all null (never fake)', xpValuesFromRates({}).xpPkr === null && xpValuesFromRates({ USD: 0.26 }).xpEur === null && xpValuesFromRates(null).xpUsdt === null);
    ok('BTC value math: 1.3333 USDT / 90000 = 0.00001481 BTC', xpBtcValue(1.3333, 90000) === 0.00001481);
    ok('BTC value math: no BTC price -> null (never fake)', xpBtcValue(1.3333, null) === null && xpBtcValue(1.3333, 0) === null && xpBtcValue(null, 90000) === null);
    // (b) BTC price fetch: seeded cache -> 90000, no live call needed.
    const btc = await getBtcUsd(getPool());
    ok('BTC price from the seeded cache', btc.btcUsd === 90000 && btc.stale === false);
    // (c) Served HTML + app.js: the peg currency name and "yuan" appear
    // nowhere user-visible.
    const home9 = await (await fetch(base + '/')).text();
    ok('served HTML never names the peg currency or yuan', !/saudi riyal|riyal|\bsar\b|yuan/i.test(home9));
    const appJs9 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('app.js never names the peg currency or yuan', !/saudi riyal|riyal|\bsar\b|yuan/i.test(appJs9));
    // (d) /me reports the wallet value in USDT (the withdrawal currency).
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('xp', '{"xpPkr":368.21,"xpUsdt":1.3333,"xpEur":1.2318}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    r = await call('POST', '/api/owner/create-account', { name: 'Rem Test', email: 'rem@test.local', phone: '03000000007', pin: '2222' }, ownerToken);
    ok('remaining test account created', r.status === 200);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'rem@test.local', amount: 100, wallet: 'atm', note: 'remaining test' }, ownerToken);
    ok('remaining test account funded 100 XP', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/login', { email: 'rem@test.local', pin: '2222' });
    const remToken = r.data.token;
    r = await call('GET', '/api/me', null, remToken);
    ok('/me reports the wallet value in USDT (100 x 1.3333)', r.status === 200 && r.data.remainingUsdt === 133.33);
    // (e) Old-shape price cache migration: a fresh row cached before the
    // formula change ({ xpPkr, cnyPkr }, no xpUsdt/xpEur) must be
    // refreshed from the live feed, not served as-is (the frontend
    // would show "—" for the price). If the feed itself is down, the
    // response must still be flagged stale rather than faked.
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('xp', '{"xpPkr":66.47,"cnyPkr":41.47}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    r = await call('GET', '/api/token-price');
    ok('old-shape price cache is refreshed to the new shape', r.status === 200 && ((r.data.xpUsdt === null && r.data.stale === true) || (r.data.xpUsdt > 1 && r.data.xpUsdt < 2 && r.data.xpEur > 1 && r.data.xpEur < 2 && r.data.cnyPkr === undefined)));

    // 27. XP amounts are flat XP only — referral bonus 10 XP (not 10x),
    // withdrawal fees in XP only, transfers in XP only (owner rule
    // 2026-12-06). Profit distribution stays percentage-based and
    // trading leverage (1x/5x/10x/20x/50x) is untouched — so the "no 10x"
    // checks below cover BONUS / FEE / TRANSFER amount strings only, not
    // the Lucky Wheel 10x payout or the leverage buttons.
    // (a) Referral bonus: exactly 10 XP flat, in Cash, on verification.
    r = await call('POST', '/api/owner/create-account', { name: 'Ref Test', email: 'ref@test.local', phone: '03000000011', pin: '2222' }, ownerToken);
    ok('referrer account created', r.status === 200);
    const refCode = (await pool.query("SELECT referral_code FROM accounts WHERE email='ref@test.local'")).rows[0].referral_code;
    const refCashBefore = Number((await pool.query("SELECT cash_xp FROM accounts WHERE email='ref@test.local'")).rows[0].cash_xp);
    r = await call('POST', '/api/register', { name: 'Referred Test', email: 'referred@test.local', phone: '03000000012', pin: '2222', referralCode: refCode, channel: 'sms' });
    ok('referred account registered with the referrer code', r.status === 200 && !!r.data.accountId);
    const referredCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='referred@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'referred@test.local', code: referredCode });
    ok('referral bonus is exactly 10 XP flat (not 10x)', r.status === 200 && r.data.verified === true && r.data.bonus && r.data.bonus.amount === 10);
    const refCashAfter = Number((await pool.query("SELECT cash_xp FROM accounts WHERE email='ref@test.local'")).rows[0].cash_xp);
    ok('referrer Cash gained exactly 10 XP', refCashAfter === refCashBefore + 10);
    const refLedger = await pool.query(
      `SELECT amount, note FROM token_ledger WHERE account_id = (SELECT id FROM accounts WHERE email='ref@test.local')
       AND kind = 'referral_bonus' ORDER BY id DESC LIMIT 1`
    );
    ok('referral ledger row is 10 XP in Cash', refLedger.rows.length === 1 && Number(refLedger.rows[0].amount) === 10 && refLedger.rows[0].note === 'you got 10 referral tokens');
    // (b) Withdrawal fees are XP-only figures in every user-visible string.
    // (The receipt's dollar figure is the withdrawal AMOUNT's value, and
    // its fee fields are XP numbers — proven end to end in §23.)
    const home10 = await (await fetch(base + '/')).text();
    ok('fee strings say 0.2 XP / 15 XP, never dollars', home10.includes('fee 0.2 XP') && home10.includes('a one-time 15 XP fee') && home10.includes('Direct ATM withdrawal carries a 15 XP fee') && home10.includes('Fee: <b>0.2 XP</b>'));
    const appJs10 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('owner approval message shows the fee in XP', appJs10.includes("fee ' + fmt(r.feeXp) + ' XP") && appJs10.includes('Direct ATM (15 XP fee)'));
    ok('move-to-Cash message shows the 15 XP fee', appJs10.includes('Moved to Cash. One-time 15 XP fee paid'));
    // (c) No "10x" attached to any referral / fee / transfer amount.
    ok('referral bonus displays as flat 10 XP everywhere', home10.includes('<b>10 XP</b> per verified referral') && home10.includes('REFERRAL BONUS <b>10 XP PER VERIFIED REFERRAL</b>') && home10.includes('earns you 10 XP in Cash'));
    ok('no 10x next to a referral or fee amount (landing HTML)', !/referral[^<]{0,30}10x|10x[^<]{0,30}referral|fee[^<]{0,30}10x|10x[^<]{0,30}fee/i.test(home10));
    ok('no 10x next to a referral or fee amount (frontend JS)', !/referral[^]{0,30}10x|10x[^]{0,30}referral|fee[^]{0,30}10x|10x[^]{0,30}fee/i.test(appJs10));
    // (d) Transfers / moves show XP amounts only, never a fiat figure.
    ok('send and ledger amounts show XP only', appJs10.includes("msg('Sent ' + fmt($('sendAmount').value) + ' XP to '") && appJs10.includes("fmt(x.amount) + ' XP</b></li>'"));

    // 28. Bitget-style look redesign (owner order 2026-12-06): the site
    // looks like a modern exchange (live markets table, section heads,
    // dark footer band) with the SAME colours — the palette is untouched.
    // The price display is USDT only: "1 XP = 1.3333 USDT".
    // (a) Served landing HTML: markets table + section heads + footer.
    const home11 = await (await fetch(base + '/')).text();
    ok('landing has the live markets table', home11.includes('id="marketTable"') && home11.includes('id="mktXpPrice"') && home11.includes('id="mktBtcPrice"') && home11.includes('id="mktGoldPrice"') && home11.includes('id="mktXpSpark"') && home11.includes('id="mktBtcSpark"') && home11.includes('id="mktGoldSpark"') && home11.includes('Live markets'));
    ok('landing has exchange-style section heads', home11.includes('LIVE MARKETS') && home11.includes('PLAY &amp; TRADE') && home11.includes('TOP PERFORMERS') && home11.includes('NEED HELP?'));
    ok('landing has the dark footer band', home11.includes('class="foot"') && home11.includes('foot-links') && home11.includes('Trade XP'));
    // (b) Colours are unchanged: the exact palette values are still there.
    const stylesCss11 = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('palette unchanged', stylesCss11.includes('--ink: #0a2138;') && stylesCss11.includes('--green: #00a862;') && stylesCss11.includes('--green-d: #007a46;') && stylesCss11.includes('--teal: #00b8a9;') && stylesCss11.includes('--gold: #ffb300;') && stylesCss11.includes('--gold-d: #c47f00;') && stylesCss11.includes('--bg: #eefaff;') && stylesCss11.includes('--card: #ffffff;') && stylesCss11.includes('--red: #e63946;') && stylesCss11.includes('--line: #d7ecf5;'));
    // (c) Frontend: the markets table is fed by real data only, and the
    // leaderboard has rank badges.
    const appJs11 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('markets table renders real XP/BTC/Gold data', appJs11.includes('renderMarketTable()') && appJs11.includes('state.market') && appJs11.includes('heroAssetChange') && appJs11.includes('formatXpPriceLanding(xp)') && appJs11.includes('drawSpark'));
    ok('leaderboard rows carry rank badges', appJs11.includes('lb-rank') && appJs11.includes("' top' + x.rank") && stylesCss11.includes('.lb-rank.top1'));

    // 29. Owner-gated member PIN reset (owner order 2026-12-06): the
    // root account's PIN was forgotten — the owner resets it from the
    // panel. No self-serve reset exists; /api/change-pin still needs
    // the current PIN.
    // (a) Create + login with the old PIN.
    r = await call('POST', '/api/owner/create-account', { name: 'Pin Test', email: 'pin@test.local', phone: '03000000021', pin: '1111' }, ownerToken);
    ok('pin-reset test account created', r.status === 200);
    r = await call('POST', '/api/login', { email: 'pin@test.local', pin: '1111' });
    ok('login with the old PIN works before reset', r.status === 200 && !!r.data.token);
    // (b) Wrong owner token -> 401; invalid new PIN -> 400; unknown email -> 404.
    r = await call('POST', '/api/owner/reset-pin', { email: 'pin@test.local', newPin: '2222' }, 'bad-owner-token');
    ok('reset-pin with a wrong owner token is refused', r.status === 401);
    r = await call('POST', '/api/owner/reset-pin', { email: 'pin@test.local', newPin: '12' }, ownerToken);
    ok('reset-pin with an invalid new PIN is refused', r.status === 400 && r.data.error === 'pin_invalid');
    r = await call('POST', '/api/owner/reset-pin', { email: 'nobody@test.local', newPin: '2222' }, ownerToken);
    ok('reset-pin for an unknown email is refused', r.status === 404 && r.data.error === 'account_not_found');
    // (c) Block the account first (5 failures), then reset: old PIN must
    // fail, new PIN must work, failures cleared, pin_changed_at set.
    await pool.query("UPDATE accounts SET failed_pin_attempts = 5, status = 'blocked' WHERE email = 'pin@test.local'");
    r = await call('POST', '/api/owner/reset-pin', { email: 'pin@test.local', newPin: '2222' }, ownerToken);
    ok('owner resets the PIN', r.status === 200 && r.data.ok === true);
    const pinRow = (await pool.query("SELECT failed_pin_attempts, pin_changed_at, status FROM accounts WHERE email = 'pin@test.local'")).rows[0];
    ok('reset clears failures, unblocks and sets pin_changed_at', Number(pinRow.failed_pin_attempts) === 0 && !!pinRow.pin_changed_at && pinRow.status === 'active');
    r = await call('POST', '/api/login', { email: 'pin@test.local', pin: '1111' });
    ok('login with the old PIN fails after reset', r.status === 401);
    r = await call('POST', '/api/login', { email: 'pin@test.local', pin: '2222' });
    ok('login with the new PIN works after reset', r.status === 200 && !!r.data.token);
    // (d) Served HTML: the reset form is in the owner panel, and the
    // PIN is never shown back.
    const home12 = await (await fetch(base + '/')).text();
    ok('owner panel has the reset PIN form', home12.includes('id="rpEmail"') && home12.includes('id="rpPin"') && home12.includes('id="rpBtn"') && home12.includes('Reset a member PIN'));

    // 30. Lucky Wheel preview on the front page (owner order 2026-12-06):
    // the wheel was invisible on the landing — clients could not see it
    // to play. The PLAY & TRADE section now has three preview cards:
    // Trade XP, Code Breaker and Lucky Wheel. The wheel preview is a
    // scripted demo only (no XP, no server call); the real wheel still
    // needs login + a verified account.
    const home13 = await (await fetch(base + '/')).text();
    ok('landing has the Lucky Wheel preview card', home13.includes('id="wheelPreview"') && home13.includes('id="wheelPreviewDisc"') && home13.includes('id="wheelPreviewResult"') && home13.includes('id="openWheelBtn"') && home13.includes('Lucky Wheel — preview') && home13.includes('Play Lucky Wheel') && home13.includes('Demo only — no XP involved') && home13.includes('login to play for real XP'));
    ok('landing games section now has all three previews', home13.includes('id="gamePreviews"') && home13.includes('id="tradePreviewChart"') && home13.includes('id="cbPreview"') && home13.includes('id="wheelPreview"'));
    const appJs13 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('wheel preview builds a 0–9 wheel and spins a fixed demo cycle', appJs13.includes('startWheelPreview') && appJs13.includes('WHEEL_PREVIEW_SEQ') && appJs13.includes('for (let i = 0; i <= 9; i++)') && appJs13.includes("Pin landed on ' + n + ' — demo only, no XP involved."));
    ok('wheel preview never calls the real wheel API', appJs13.split("'/api/wheel'").length - 1 === 1);
    ok('wheel preview button opens the real wheel view', appJs13.includes("$('openWheelBtn').addEventListener('click', () => show('wheel'))"));
    const stylesCss13 = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('wheel preview styles exist', stylesCss13.includes('.wheel-preview') && stylesCss13.includes('.wp-num') && stylesCss13.includes('.wp-pin') && stylesCss13.includes('.wp-hub'));

    // 31. Games visible INSIDE the real account (owner order 2026-12-06):
    // after login the member saw no Trade / Wheel / Code Breaker anywhere
    // — the only paths were the top nav (a hidden-scrollbar sideways strip
    // on phones, game tabs mid-list) and the landing previews. Root cause:
    // the My Account dashboard had no game entry points at all, and the
    // mobile nav gave no cue it scrolls. Fix: a Play games card on the
    // dashboard + a scroll-fade cue on the mobile nav strip.
    const home14 = await (await fetch(base + '/')).text();
    ok('dashboard has the Play games card', home14.includes('id="dashGames"') && home14.includes('id="dashTradeBtn"') && home14.includes('id="dashWheelBtn"') && home14.includes('id="dashCbBtn"') && home14.includes('Play games') && home14.includes('Trade XP') && home14.includes('Lucky Wheel') && home14.includes('Code Breaker'));
    ok('game views and nav buttons exist', home14.includes('id="view-trading"') && home14.includes('id="view-wheel"') && home14.includes('id="view-codebreaker"') && home14.includes('data-view="trading"') && home14.includes('data-view="wheel"') && home14.includes('data-view="codebreaker"'));
    const appJs14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('dashboard game buttons open the real games', appJs14.includes("$('dashTradeBtn').addEventListener('click', () => show('trading'))") && appJs14.includes("$('dashWheelBtn').addEventListener('click', () => show('wheel'))") && appJs14.includes("$('dashCbBtn').addEventListener('click', () => show('codebreaker'))"));
    const stylesCss14 = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('mobile nav strip has a scroll-fade cue', stylesCss14.includes('mask-image: linear-gradient(90deg, #000 92%, transparent 100%)'));
    // Owner verify-now (already existed, untested): an unverified member
    // is verified by the owner without the email-OTP path.
    r = await call('POST', '/api/register', { name: 'Verify Test', email: 'verify@test.local', phone: '03000000022', pin: '3333', referralCode: 'EXP-6CV2E3', channel: 'sms' });
    ok('verify-now test account registered unverified', r.status === 200 && !!r.data.accountId);
    r = await call('POST', '/api/login', { email: 'verify@test.local', pin: '3333' });
    ok('unverified member can log in', r.status === 200 && !!r.data.token);
    const verifyToken = r.data.token;
    r = await call('GET', '/api/me', null, verifyToken);
    ok('member starts unverified', r.status === 200 && r.data.account.verified === false);
    r = await call('POST', '/api/owner/verify-now', { email: 'nobody@test.local' }, ownerToken);
    ok('verify-now for an unknown email is refused', r.status === 400 && r.data.error === 'account_not_found');
    r = await call('POST', '/api/owner/verify-now', { email: 'verify@test.local' }, ownerToken);
    ok('owner verifies the account', r.status === 200 && r.data.verified === true);
    r = await call('GET', '/api/me', null, verifyToken);
    ok('member is verified after verify-now', r.status === 200 && r.data.account.verified === true);

    // 32. Login/logout (owner order 2026-12-06): Logout was buried in
    // the account chip and logout landed on the Register form; the
    // session stayed alive server-side. Fix: a Logout button in the top
    // nav, logout lands on the Login form, POST /api/logout deletes the
    // session row.
    const home15 = await (await fetch(base + '/')).text();
    ok('top nav has a Logout button', home15.includes('id="navLogoutBtn"') && home15.includes('>Logout</button>'));
    ok('login form has the register link', home15.includes('id="loginBtn"') && home15.includes('id="showRegister"') && home15.includes('No account yet?'));
    const appJs15 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('login shows the nav Logout button', appJs15.includes("$('navLogoutBtn').style.display = 'inline-block';"));
    ok('logout calls the server and lands on Login', appJs15.includes("await api('/api/logout', { method: 'POST' })") && appJs15.includes('setLoggedOut(true)') && appJs15.includes("$('loginBox').style.display = 'block';") && appJs15.includes("$('registerBox').style.display = 'none';"));
    ok('both Logout buttons share one logout path', appJs15.includes("$('logoutBtn').addEventListener('click', doLogout);") && appJs15.includes("$('navLogoutBtn').addEventListener('click', doLogout);"));
    // End-to-end: login -> logout deletes the session -> old token dead
    // -> login again works.
    r = await call('POST', '/api/login', { email: 'ali@test.local', pin: '2222' });
    ok('login works before logout', r.status === 200 && !!r.data.token);
    const logoutToken = r.data.token;
    r = await call('POST', '/api/logout', null, logoutToken);
    ok('server logout succeeds', r.status === 200 && r.data.ok === true);
    const sessAfter = await pool.query('SELECT COUNT(*) AS n FROM sessions WHERE token = $1', [logoutToken]);
    ok('server session row is deleted', Number(sessAfter.rows[0].n) === 0);
    r = await call('GET', '/api/me', null, logoutToken);
    ok('old token is dead after logout', r.status === 401);
    r = await call('POST', '/api/logout', null, null);
    ok('logout without a token is refused', r.status === 401);
    r = await call('POST', '/api/login', { email: 'ali@test.local', pin: '2222' });
    ok('login again works after logout', r.status === 200 && !!r.data.token);
    r = await call('GET', '/api/me', null, r.data.token);
    ok('new session works after re-login', r.status === 200 && r.data.account.email === 'ali@test.local');

    // 33. BTC market in the terminal (owner order 2026-12-06): BTC
    // trades ALONGSIDE XP (XP stays). Margin is staked in XP from the
    // Game balance, converted to USDT at the live XP price; P/L is
    // computed in USDT and credited back to the Game balance in XP.
    // Seeded: BTC $90,000, 1 XP = 1.3333 USDT — margin 10 XP =
    // 13.33 USDT, notional at 10x = 133.30.
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('xp', '{"xpPkr":368.21,"xpUsdt":1.3333,"xpEur":1.2318}'::jsonb, now()),
       ('btcusd', '{"btcUsd":90000}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    const setBtcPrice = async (v) => {
      await pool.query(
        "UPDATE price_cache SET value_json = $1::jsonb, updated_at = now() WHERE key = 'btcusd'",
        [JSON.stringify({ btcUsd: v })]
      );
    };
    r = await call('POST', '/api/owner/create-account', { name: 'BTC Test', email: 'btc@test.local', phone: '03000000031', pin: '2222' }, ownerToken);
    ok('BTC test account created', r.status === 200 && !!r.data.accountId);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'btc@test.local', amount: 100, wallet: 'atm', note: 'btc test' }, ownerToken);
    ok('BTC member funded with 100 ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/login', { email: 'btc@test.local', pin: '2222' });
    ok('BTC member login works', r.status === 200 && !!r.data.token);
    const btcToken = r.data.token;
    const btcGame = async () => Number((await pool.query("SELECT game_xp FROM accounts WHERE email='btc@test.local'")).rows[0].game_xp);
    r = await call('POST', '/api/move-to-game', { amount: 100, pin: '2222' }, btcToken);
    ok('BTC member moves 100 XP to Game balance', r.status === 200 && r.data.gameAfter === 100 && r.data.atmAfter === 0);
    // Market switcher + chart source per market (frontend).
    const home16 = await (await fetch(base + '/')).text();
    ok('terminal has the XP / BTC market switcher', home16.includes('data-market="xp"') && home16.includes('data-market="btc"'));
    const appJs16 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('BTC market loads live Binance candles, XP loads XP candles', appJs16.includes("if (state.tradeMarket === 'btc') loadBtcCandles();") && appJs16.includes('else loadXpCandles();') && appJs16.includes("'/api/market-candles?symbol=BTCUSDT'"));
    ok('BTC chart label is "1 BTC = $X" (live price, one line)', appJs16.includes("'1 BTC = $' + fmt(b)") && appJs16.includes("if (state.tradeMarket === 'btc')"));
    ok('terminal sends the market with every open', appJs16.includes('market: state.tradeMarket,'));
    // LONG win: entry 90000, +10% to 99000 -> P/L +13.33 USDT = +10 XP.
    let btcBefore = await btcGame();
    r = await call('POST', '/api/positions/open', { market: 'btc', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, btcToken);
    ok('BTC LONG 10x opened: margin 10 XP = 13.33 USDT @ $90000', r.status === 200 && r.data.market === 'btc' && r.data.marginUsdt === 13.33 && r.data.entryPriceUsdt === 90000 && r.data.status === 'open');
    const btcLongId = r.data.positionId;
    ok('BTC margin staked from Game balance', (await btcGame()) === btcBefore - 10);
    r = await call('GET', '/api/positions', null, btcToken);
    const btcOpen = r.data.open.find((p) => p.id === btcLongId);
    ok('open BTC position carries market btc + live USDT price', !!btcOpen && btcOpen.market === 'btc' && btcOpen.currentPriceUsdt === 90000 && btcOpen.liquidationPriceUsdt === 81000);
    await setBtcPrice(99000);
    r = await call('GET', '/api/positions', null, btcToken);
    const btcLive = r.data.open.find((p) => p.id === btcLongId);
    ok('BTC LONG +10%: P/L +13.33 USDT / +10 XP / +100%', !!btcLive && btcLive.pnlUsdt === 13.33 && btcLive.pnlXp === 10 && btcLive.pnlPct === 100);
    r = await call('POST', '/api/positions/close', { positionId: btcLongId }, btcToken);
    ok('BTC LONG close credits margin + P/L (10 + 10)', r.status === 200 && r.data.pnlXp === 10 && r.data.creditXp === 20);
    ok('Game balance after BTC LONG win', (await btcGame()) === btcBefore + 10);
    // SHORT win: entry 90000, -10% to 81000 -> P/L +13.33 USDT = +10 XP.
    btcBefore = await btcGame();
    await setBtcPrice(90000);
    r = await call('POST', '/api/positions/open', { market: 'btc', direction: 'short', marginXp: 10, leverage: 10, marginMode: 'isolated' }, btcToken);
    ok('BTC SHORT 10x opened at $90000', r.status === 200 && r.data.market === 'btc');
    const btcShortId = r.data.positionId;
    await setBtcPrice(81000);
    r = await call('GET', '/api/positions', null, btcToken);
    const btcShortLive = r.data.open.find((p) => p.id === btcShortId);
    ok('BTC SHORT -10%: P/L +13.33 USDT / +10 XP', !!btcShortLive && btcShortLive.pnlUsdt === 13.33 && btcShortLive.pnlXp === 10);
    r = await call('POST', '/api/positions/close', { positionId: btcShortId }, btcToken);
    ok('BTC SHORT close credits margin + P/L (10 + 10)', r.status === 200 && r.data.pnlXp === 10 && r.data.creditXp === 20);
    // TP hit (BTC LONG): entry 90000, TP 99000, price 99000 -> 'tp'.
    await setBtcPrice(90000);
    btcBefore = await btcGame();
    r = await call('POST', '/api/positions/open', { market: 'btc', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated', tp: 99000, sl: 81000 }, btcToken);
    ok('BTC LONG with TP 99000 / SL 81000 opened', r.status === 200);
    const btcTpId = r.data.positionId;
    await setBtcPrice(99000);
    r = await call('GET', '/api/positions', null, btcToken);
    const btcTpClosed = r.data.closed.find((p) => p.id === btcTpId);
    ok('BTC TP hit closes with reason tp (+10 XP)', !!btcTpClosed && btcTpClosed.closeReason === 'tp' && btcTpClosed.pnlXp === 10);
    // Isolated liquidation (BTC LONG 10x): price to 81000, margin lost.
    await setBtcPrice(90000);
    btcBefore = await btcGame();
    const rootBeforeLiq = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/positions/open', { market: 'btc', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, btcToken);
    ok('BTC LONG opened for isolated liquidation', r.status === 200);
    const btcLiqId = r.data.positionId;
    await setBtcPrice(81000);
    r = await call('GET', '/api/positions', null, btcToken);
    const btcLiqClosed = r.data.closed.find((p) => p.id === btcLiqId);
    ok('BTC isolated liquidation: reason liquidation, P/L -10 XP', !!btcLiqClosed && btcLiqClosed.closeReason === 'liquidation' && btcLiqClosed.pnlXp === -10);
    ok('Game balance after BTC isolated liquidation (margin gone)', (await btcGame()) === btcBefore - 10);
    const rootAfterLiq = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    ok('liquidated BTC margin goes to the house (+10 XP)', rootAfterLiq === rootBeforeLiq + 10);
    // Cross liquidation (BTC): fresh member, 30 XP in the Game balance,
    // LONG 10x cross, margin 10. Liq 62993.25 (margin 13.33 + Game 20 x
    // 1.3333 = 40 USDT).
    r = await call('POST', '/api/owner/create-account', { name: 'BTC Cross', email: 'btccross@test.local', phone: '03000000032', pin: '2222' }, ownerToken);
    ok('BTC cross test account created', r.status === 200 && !!r.data.accountId);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'btccross@test.local', amount: 30, wallet: 'atm', note: 'btc cross test' }, ownerToken);
    ok('BTC cross member funded with 30 ATM', r.status === 200 && r.data.balanceAfter === 30);
    r = await call('POST', '/api/login', { email: 'btccross@test.local', pin: '2222' });
    ok('BTC cross member login works', r.status === 200 && !!r.data.token);
    const btcCrossToken = r.data.token;
    r = await call('POST', '/api/move-to-game', { amount: 30, pin: '2222' }, btcCrossToken);
    ok('BTC cross member moves 30 XP to Game balance', r.status === 200 && r.data.gameAfter === 30 && r.data.atmAfter === 0);
    await setBtcPrice(90000);
    r = await call('POST', '/api/positions/open', { market: 'btc', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'cross' }, btcCrossToken);
    ok('BTC LONG 10x Cross opened', r.status === 200);
    const btcCrossId = r.data.positionId;
    r = await call('GET', '/api/positions', null, btcCrossToken);
    const btcCrossLive = r.data.open.find((p) => p.id === btcCrossId);
    ok('BTC cross liquidation price is 62993.25', !!btcCrossLive && btcCrossLive.liquidationPriceUsdt === 62993.25);
    await setBtcPrice(62000);
    r = await call('GET', '/api/positions', null, btcCrossToken);
    const btcCrossClosed = r.data.closed.find((p) => p.id === btcCrossId);
    ok('BTC cross liquidation: reason liquidation, P/L -30 XP', !!btcCrossClosed && btcCrossClosed.closeReason === 'liquidation' && btcCrossClosed.pnlXp === -30);
    const btcCrossGame = await pool.query("SELECT game_xp FROM accounts WHERE email='btccross@test.local'");
    ok('BTC cross liquidation wipes the Game balance to 0', Number(btcCrossGame.rows[0].game_xp) === 0);
    // XP positions are unaffected by the BTC market: same member, XP
    // market, PKR entry price, market field 'xp'.
    await setXpPrice(368.21);
    await setBtcPrice(90000);
    r = await call('POST', '/api/positions/open', { market: 'xp', direction: 'long', marginXp: 10, leverage: 5, marginMode: 'isolated' }, btcToken);
    ok('XP position still opens alongside BTC', r.status === 200 && r.data.market === 'xp' && r.data.entryPricePkr === 368.21 && r.data.marginUsdt === null);
    const xpId = r.data.positionId;
    r = await call('GET', '/api/positions', null, btcToken);
    const xpOpen = r.data.open.find((p) => p.id === xpId);
    ok('open XP position carries market xp', !!xpOpen && xpOpen.market === 'xp');
    r = await call('POST', '/api/positions/close', { positionId: xpId }, btcToken);
    ok('XP position closes normally after BTC trades', r.status === 200 && r.data.creditXp === 10);
    r = await call('GET', '/api/positions', null, saraToken);
    ok('old XP positions read back with market xp', r.status === 200 && r.data.closed.length > 0 && r.data.closed.every((p) => p.market === 'xp'));
    r = await call('POST', '/api/positions/open', { market: 'eth', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, btcToken);
    ok('unknown market rejected', r.status === 400 && r.data.error === 'market_invalid');

    // 34. Dashboard batch (owner orders 2026-12-06): account name next
    // to Logout, Profile area (PIN + phrase hidden by default), Verify
    // under Withdraw, Facebook-style bell (no nav tab), Referral under
    // My Account, logout lands on Home, Play games card first, no-cache
    // headers so phones always get the fresh page.
    const home17 = await (await fetch(base + '/')).text();
    ok('nav shows the account name next to Logout', home17.includes('id="navName"') && home17.includes('id="navLogoutBtn"'));
    ok('account chip opens My Account too', home17.includes('id="chipAccountBtn"'));
    const appJs17 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('nav name is the account holder name', appJs17.includes("$('navName').textContent = account.name;"));
    ok('nav name is hidden on logout', appJs17.includes("$('navName').style.display = 'none';"));
    ok('Profile area is closed by default (button opens it)', home17.includes('id="profileCard"') && home17.includes('id="profileToggleBtn"') && home17.includes('id="profileBody" style="display:none"') && home17.includes('id="cpCurrent"') && home17.includes('id="apPhrase"'));
    ok('Change PIN + security phrase live inside the Profile only', home17.indexOf('id="profileBody"') < home17.indexOf('id="cpCurrent"') && home17.indexOf('id="profileBody"') < home17.indexOf('id="apPhrase"') && !home17.includes('id="view-pin"'));
    ok('Verify form sits under Withdraw, not openly on the dashboard', home17.includes('id="wdVerifyCard"') && home17.indexOf('id="view-withdraw"') < home17.indexOf('id="wdVerifyCard"') && !home17.includes('data-view="verify"') && !home17.includes('id="view-verify"'));
    ok('bell lives in the top bar with badge + dropdown panel', home17.includes('id="notifBellBtn"') && home17.includes('id="notifCount"') && home17.includes('id="notifPanel"') && home17.includes('id="notifSeenBtn"') && !home17.includes('data-view="notifications"'));
    ok('bell toggles the panel and closes on outside tap', appJs17.includes("$('notifBellBtn').addEventListener('click'") && appJs17.includes("closest('#notifPanel')") && appJs17.includes("closest('#notifBellBtn')"));
    ok('Referral section is under My Account (code + link + stats + list)', home17.includes('id="dashReferralCard"') && home17.includes('id="dashRefCode"') && home17.includes('id="dashRefCount"') && home17.includes('id="dashRefBonus"') && home17.includes('id="dashCopyRefBtn"') && home17.includes('id="dashRefList"') && home17.indexOf('id="view-account"') < home17.indexOf('id="dashReferralCard"'));
    ok('landing SHARE section is untouched', home17.includes('id="shareWa"') && home17.includes('id="shareFb"') && home17.includes('id="copyLinkBtn"'));
    ok('Play games card is first in My Account (before Profile + Referral)', home17.indexOf('id="dashGames"') < home17.indexOf('id="profileCard"') && home17.indexOf('id="dashGames"') < home17.indexOf('id="dashReferralCard"'));
    ok('logout switches the view back to Home', appJs17.includes("setLoggedOut(true);\n    show('home');"));
    ok('both Logout buttons share one logout path', appJs17.includes("$('logoutBtn').addEventListener('click', doLogout);") && appJs17.includes("$('navLogoutBtn').addEventListener('click', doLogout);"));
    const homeRes17 = await fetch(base + '/');
    ok('home serves no-store (no stale page on phones)', (homeRes17.headers.get('cache-control') || '').includes('no-store'));
    const appRes17 = await fetch(base + '/app.js');
    ok('app.js serves no-store too', (appRes17.headers.get('cache-control') || '').includes('no-store'));

    // 35. Admin authority + login fork + admin path (owner orders
    // 2026-12-06): the owner views any account and transfers from any
    // account with ONLY his own PIN; member login stays as the member's
    // own path; admin access happens only inside the owner's own logged
    // in account (Owner Panel), never directly.
    r = await call('POST', '/api/owner/create-account', { name: 'View Test', email: 'view@test.local', phone: '03000000033', pin: '2222' }, ownerToken);
    ok('view test account created', r.status === 200 && !!r.data.accountId);
    const viewCode = (await pool.query("SELECT referral_code FROM accounts WHERE email='view@test.local'")).rows[0].referral_code;
    r = await call('POST', '/api/owner/issue-tokens', { email: 'view@test.local', amount: 50, wallet: 'atm', note: 'view test' }, ownerToken);
    ok('view member funded with 50 ATM', r.status === 200 && r.data.balanceAfter === 50);
    r = await call('POST', '/api/login', { email: 'view@test.local', pin: '2222' });
    ok('member login still works (email + PIN)', r.status === 200 && !!r.data.token);
    const viewToken = r.data.token;
    r = await call('GET', '/api/me', null, viewToken);
    ok('member reaches their own dashboard after login', r.status === 200 && r.data.account.email === 'view@test.local');
    const viewId = (await pool.query("SELECT id FROM accounts WHERE email='view@test.local'")).rows[0].id;
    r = await call('GET', '/api/owner/account/' + viewId, null, ownerToken);
    ok('owner views any member account (full detail)', r.status === 200 && r.data.account.name === 'View Test' && Number(r.data.account.atm_xp) === 50 && Array.isArray(r.data.positions) && Array.isArray(r.data.ledger) && Array.isArray(r.data.payoutAccounts) && !!r.data.referrals);
    r = await call('GET', '/api/owner/account/' + viewId, null, viewToken);
    ok('member token cannot view another account (403)', r.status === 403 && r.data.error === 'owner_forbidden');
    r = await call('GET', '/api/owner/account/' + viewId);
    ok('view without any session is refused (401)', r.status === 401);
    r = await call('GET', '/api/owner/account/999999', null, ownerToken);
    ok('view of an unknown account is 404', r.status === 404 && r.data.error === 'account_not_found');
    // Referral-code lookup: only the code + the owner PIN.
    r = await call('GET', '/api/owner/account-by-code/' + viewCode, null, ownerToken);
    ok('owner opens the same account by referral code only', r.status === 200 && r.data.account.email === 'view@test.local' && Number(r.data.account.atm_xp) === 50);
    r = await call('GET', '/api/owner/account-by-code/' + viewCode.toLowerCase(), null, ownerToken);
    ok('referral lookup is case-insensitive', r.status === 200 && r.data.account.email === 'view@test.local');
    r = await call('GET', '/api/owner/account-by-code/EXP-XXXXXX', null, ownerToken);
    ok('lookup of an unknown code is 404', r.status === 404 && r.data.error === 'account_not_found');
    r = await call('GET', '/api/owner/account-by-code/' + viewCode, null, viewToken);
    ok('member token cannot use the referral lookup (403)', r.status === 403 && r.data.error === 'owner_forbidden');
    r = await call('GET', '/api/owner/account-by-code/' + viewCode);
    ok('lookup without an owner session is refused (401)', r.status === 401);
    // Admin transfer: ONLY the owner PIN, never the member PIN.
    const rootAtmBeforeTr = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'view@test.local', toEmail: 'root@test.local', amount: 5, pin: '9999', note: 'wrong pin test' }, ownerToken);
    ok('transfer with a wrong owner PIN is refused', r.status === 401 && r.data.error === 'owner_pin_invalid');
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'view@test.local', toEmail: 'root@test.local', amount: 5, pin: '1234' }, viewToken);
    ok('member token cannot transfer (403)', r.status === 403 && r.data.error === 'owner_forbidden');
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'view@test.local', toEmail: 'root@test.local', amount: 5, pin: '1234' });
    ok('transfer without an owner session is refused (401)', r.status === 401);
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'view@test.local', toEmail: 'view@test.local', amount: 5, pin: '1234' }, ownerToken);
    ok('transfer to the same account is refused', r.status === 400 && r.data.error === 'same_account');
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'view@test.local', toEmail: 'root@test.local', amount: 99999, pin: '1234' }, ownerToken);
    ok('transfer above the balance is refused', r.status === 400 && r.data.error === 'insufficient_balance');
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'view@test.local', toEmail: 'root@test.local', amount: 5, pin: '1234', note: 'audit test' }, ownerToken);
    ok('owner transfer works with only the owner PIN', r.status === 200 && r.data.amount === 5 && r.data.fromAtmAfter === 45);
    const rootAtmAfterTr = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    ok('transfer moves the exact amount (ATM to ATM)', rootAtmAfterTr === rootAtmBeforeTr + 5);
    const auditTr = await pool.query("SELECT detail FROM owner_actions WHERE action = 'admin_transfer' ORDER BY id DESC LIMIT 1");
    ok('transfer is audit-logged with from/to/amount', auditTr.rows.length === 1 && JSON.stringify(auditTr.rows[0].detail).includes('view@test.local') && JSON.stringify(auditTr.rows[0].detail).includes('root@test.local') && JSON.stringify(auditTr.rows[0].detail).includes('5'));
    // The lookup + transfer UI lives only inside the Owner Panel.
    ok('referral lookup + transfer form live only inside the Owner Panel', home17.indexOf('id="view-owner"') < home17.indexOf('id="owLookupCode"') && home17.indexOf('id="view-owner"') < home17.indexOf('id="trFrom"') && home17.indexOf('id="view-owner"') < home17.indexOf('id="trPin"'));

    // 36. Live supply + the house model + invisibility (owner orders
    // 2026-12-06, minting added 2026-12-07). Total supply = every ATM
    // + Cash + Game balance + open position margins — LIVE: it grows
    // by exactly the minted amount whenever the admin issues XP, and
    // stays put for every other movement (win, bonus, payout, loss,
    // fee, withdrawal, transfer — all transfers). The member never
    // learns the owner has access: member-facing entries are neutral,
    // the full detail lives only in the owner audit log.
    const totalSupply = async () => {
      const t = await pool.query(
        `SELECT COALESCE(SUM(atm_xp),0) + COALESCE(SUM(cash_xp),0) + COALESCE(SUM(game_xp),0) AS b,
                (SELECT COALESCE(SUM(margin_xp),0) FROM positions WHERE status = 'open') AS m FROM accounts`
      );
      return Math.round((Number(t.rows[0].b) + Number(t.rows[0].m)) * 100) / 100;
    };
    const base36 = await totalSupply();
    let expected36 = base36;
    r = await call('GET', '/api/owner/supply', null, ownerToken);
    ok('supply endpoint: totalSupply is the live total, no warning', r.status === 200 && r.data.totalSupply === r.data.actual && r.data.actual === base36 && r.data.warning === null && typeof r.data.houseAtm === 'number' && typeof r.data.membersTotal === 'number' && typeof r.data.circulating === 'number');
    ok('supply splits house vs members consistently', Math.round((r.data.houseAtm + r.data.houseCash + r.data.houseGame + r.data.membersTotal + r.data.openMargins) * 100) / 100 === base36 && typeof r.data.gameTotal === 'number');
    r = await call('GET', '/api/owner/supply', null, viewToken);
    ok('supply rejects a member token (403)', r.status === 403 && r.data.error === 'owner_forbidden');
    r = await call('GET', '/api/owner/supply');
    ok('supply without a session is refused (401)', r.status === 401);
    ok('total supply is the live total before the sequence', (await totalSupply()) === base36);
    // Full sequence on a fresh member: issue, referral, wheel win/loss,
    // code breaker win + loss, trade win + loss + liquidation,
    // withdrawal, transfer, profit distribution — total grows only by
    // the minted issue, then stays put (transfers only).
    r = await call('POST', '/api/owner/create-account', { name: 'Supply Test', email: 'supply@test.local', phone: '03000000034', pin: '2222' }, ownerToken);
    ok('supply test account created', r.status === 200 && !!r.data.accountId);
    const supplyCode = (await pool.query("SELECT referral_code FROM accounts WHERE email='supply@test.local'")).rows[0].referral_code;
    const houseBeforeIssue = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'supply@test.local', amount: 100, wallet: 'atm' }, ownerToken);
    ok('issue mints 100 XP', r.status === 200 && r.data.balanceAfter === 100);
    ok('issue does NOT deduct from the house', Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp) === houseBeforeIssue);
    expected36 += 100;
    ok('supply grows by exactly the minted 100 XP', (await totalSupply()) === expected36);
    const supplyIssueLed = await pool.query(
      "SELECT note FROM token_ledger WHERE account_id = (SELECT id FROM accounts WHERE email='supply@test.local') AND kind = 'issue' ORDER BY id DESC LIMIT 1"
    );
    ok('issue ledger note is neutral (no owner mention)', supplyIssueLed.rows.length === 1 && supplyIssueLed.rows[0].note === 'XP issued' && !/owner|admin/i.test(supplyIssueLed.rows[0].note));
    r = await call('POST', '/api/login', { email: 'supply@test.local', pin: '2222' });
    ok('supply member login works', r.status === 200 && !!r.data.token);
    const supplyToken = r.data.token;
    r = await call('POST', '/api/move-to-game', { amount: 50, pin: '2222' }, supplyToken);
    ok('supply member moves 50 XP to Game balance first', r.status === 200 && r.data.gameAfter === 50 && r.data.atmAfter === 50);
    ok('supply stays put after the Game transfer', (await totalSupply()) === expected36);
    r = await call('POST', '/api/register', { name: 'Supply Ref', email: 'supplyref@test.local', phone: '03000000035', pin: '2222', referralCode: supplyCode, channel: 'sms' });
    ok('supply referral registered', r.status === 200 && !!r.data.accountId);
    const supplyRefCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='supplyref@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'supplyref@test.local', code: supplyRefCode });
    ok('supply referral verified, 10 XP bonus paid from the house', r.status === 200 && r.data.verified === true && r.data.bonus && r.data.bonus.amount === 10);
    ok('supply stays put after referral bonus', (await totalSupply()) === expected36);
    r = await call('POST', '/api/login', { email: 'supplyref@test.local', pin: '2222' });
    ok('supply referral login works', r.status === 200 && !!r.data.token);
    const supplyRefToken = r.data.token;
    r = await call('POST', '/api/wheel', { pick: 3, bet: 10 }, supplyToken);
    ok('wheel spin settles against the house', r.status === 200 && typeof r.data.won === 'boolean' && typeof r.data.gameAfter === 'number');
    ok('supply stays put after a wheel spin', (await totalSupply()) === expected36);
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, supplyToken);
    ok('code breaker started (house covers the 5x max payout)', r.status === 200 && !!r.data.gameId);
    const supCbLose = r.data.gameId;
    await pool.query("UPDATE code_breaker_games SET secret = '1234' WHERE id = $1", [supCbLose]);
    for (let i = 0; i < 8; i++) {
      r = await call('POST', '/api/codebreaker/guess', { gameId: supCbLose, guess: '0000' }, supplyToken);
    }
    ok('code breaker loss keeps the stake in the house', r.status === 200 && r.data.status === 'lost');
    ok('supply stays put after a code breaker loss', (await totalSupply()) === expected36);
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, supplyToken);
    ok('second code breaker started', r.status === 200 && !!r.data.gameId);
    const supCbWin = r.data.gameId;
    await pool.query("UPDATE code_breaker_games SET secret = '5678' WHERE id = $1", [supCbWin]);
    r = await call('POST', '/api/codebreaker/guess', { gameId: supCbWin, guess: '5678' }, supplyToken);
    ok('code breaker win in 1 try pays 5x from the house', r.status === 200 && r.data.status === 'won' && r.data.payout === 50);
    ok('supply stays put after a code breaker win', (await totalSupply()) === expected36);
    await setXpPrice(360);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, supplyToken);
    ok('supply trade LONG opened (margin held in the supply total)', r.status === 200);
    ok('supply stays put with an open position', (await totalSupply()) === expected36);
    const supLongId = r.data.positionId;
    await setXpPrice(396);
    r = await call('POST', '/api/positions/close', { positionId: supLongId }, supplyToken);
    ok('supply trade win settles against the house (+9.09 XP)', r.status === 200 && r.data.pnlXp === 9.09 && r.data.creditXp === 19.09);
    ok('supply stays put after a trade win', (await totalSupply()) === expected36);
    await setXpPrice(360);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 5, marginMode: 'isolated' }, supplyToken);
    ok('supply loss trade opened', r.status === 200);
    const supLossId = r.data.positionId;
    await setXpPrice(342);
    r = await call('POST', '/api/positions/close', { positionId: supLossId }, supplyToken);
    ok('supply trade loss settles against the house (-2.63 XP)', r.status === 200 && r.data.pnlXp === -2.63 && r.data.creditXp === 7.37);
    ok('supply stays put after a trade loss', (await totalSupply()) === expected36);
    await setXpPrice(360);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, supplyToken);
    ok('supply liquidation trade opened', r.status === 200);
    const supLiqId = r.data.positionId;
    await setXpPrice(324);
    r = await call('GET', '/api/positions', null, supplyToken);
    const supLiqClosed = r.data.closed.find((p) => p.id === supLiqId);
    ok('supply trade liquidated (margin to the house)', !!supLiqClosed && supLiqClosed.closeReason === 'liquidation' && supLiqClosed.pnlXp === -10);
    ok('supply stays put after a liquidation', (await totalSupply()) === expected36);
    await setXpPrice(368.21);
    r = await call('POST', '/api/move-to-cash', { amount: 30, pin: '2222' }, supplyToken);
    ok('supply member moves 30 XP to Cash (Cash was 10 from the referral bonus)', r.status === 200 && r.data.cashAfter === 40);
    const SUP_WALLET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    r = await call('POST', '/api/withdraw', { walletAddress: SUP_WALLET, amount: 30, pin: '2222' }, supplyToken);
    ok('supply withdrawal awaits member OTP', r.status === 200 && r.data.status === 'awaiting_member_otp');
    const supWCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='supply@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'supply@test.local', code: supWCode }, supplyToken);
    ok('supply withdrawal placed as pending', r.status === 200 && r.data.status === 'pending');
    const supWd = await pool.query(
      "SELECT id FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='supply@test.local') ORDER BY id DESC LIMIT 1"
    );
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: supWd.rows[0].id }, ownerToken);
    ok('supply withdrawal sent (XP returns to the house)', r.status === 200 && r.data.status === 'sent');
    ok('supply stays put after a withdrawal', (await totalSupply()) === expected36);
    r = await call('POST', '/api/send-tokens', { to: 'supplyref@test.local', amount: 5, pin: '2222' }, supplyToken);
    ok('supply member transfer works', r.status === 200 && r.data.receiver === 'Supply Ref');
    ok('supply stays put after a transfer', (await totalSupply()) === expected36);
    r = await call('POST', '/api/owner/distribute-profit', { percentage: 1, basis: 'balance', note: 'supply test' }, ownerToken);
    ok('profit distribution is house-funded', r.status === 200 && r.data.distributedCount > 0 && r.data.totalXp > 0);
    ok('supply stays put after the full sequence', (await totalSupply()) === expected36);
    r = await call('GET', '/api/owner/supply', null, ownerToken);
    ok('supply endpoint still reads the live total', r.status === 200 && r.data.actual === expected36 && r.data.totalSupply === expected36 && r.data.warning === null);
    // House-insufficiency: drain the house to 0 XP. Issue-tokens is
    // MINTING now, so it still succeeds — but every house-funded
    // action (wheel, code breaker, referral bonus) still fails or is
    // skipped cleanly instead of minting.
    const rootAtmSaved = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    const preDrain = await totalSupply();
    await pool.query("UPDATE accounts SET atm_xp = 0 WHERE email='root@test.local'");
    r = await call('POST', '/api/owner/issue-tokens', { email: 'supply@test.local', amount: 100, wallet: 'atm', note: 'drain test' }, ownerToken);
    ok('issue still succeeds with the house at 0 XP (minting)', r.status === 200 && r.data.balanceAfter === 100);
    ok('issue does not touch the drained house', Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp) === 0);
    ok('supply grows by exactly the minted 100 XP while drained', (await totalSupply()) === Math.round((preDrain - rootAtmSaved + 100) * 100) / 100);
    r = await call('POST', '/api/wheel', { pick: 3, bet: 10 }, supplyToken);
    ok('wheel bet rejected when the house cannot cover the 10x payout', r.status === 400 && r.data.error === 'house_insufficient');
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, supplyToken);
    ok('code breaker rejected when the house cannot cover the 5x payout', r.status === 400 && r.data.error === 'house_insufficient');
    const rootCashBeforeSkip = Number((await pool.query("SELECT cash_xp FROM accounts WHERE email='root@test.local'")).rows[0].cash_xp);
    r = await call('POST', '/api/register', { name: 'Skip Ref', email: 'skipref@test.local', phone: '03000000036', pin: '2222', referralCode: 'EXP-6CV2E3', channel: 'sms' });
    ok('skip-ref member registered while the house is drained', r.status === 200 && !!r.data.accountId);
    const skipCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='skipref@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'skipref@test.local', code: skipCode });
    ok('member still verifies, but the 10 XP bonus is skipped (never minted)', r.status === 200 && r.data.verified === true && !r.data.bonus);
    const rootCashAfterSkip = Number((await pool.query("SELECT cash_xp FROM accounts WHERE email='root@test.local'")).rows[0].cash_xp);
    ok('no bonus was paid while the house was drained', rootCashAfterSkip === rootCashBeforeSkip);
    await pool.query('UPDATE accounts SET atm_xp = $1 WHERE email = $2', [rootAtmSaved, 'root@test.local']);
    ok('supply is back to the pre-drain total plus the minted 100 XP', (await totalSupply()) === Math.round((preDrain + 100) * 100) / 100);
    expected36 = Math.round((preDrain + 100) * 100) / 100;
    // Invisibility: the member sees a neutral entry, the owner audit
    // log carries the full detail, and no member-facing surface ever
    // mentions the owner's access. (The supply member's ATM is empty
    // after the sequence above — games/trades draw from the Game
    // balance and the send spent the last 5 ATM — so top it up first.)
    r = await call('POST', '/api/owner/issue-tokens', { email: 'supply@test.local', amount: 10, wallet: 'atm', note: 'invisibility top-up' }, ownerToken);
    ok('supply member topped up for the invisibility transfer', r.status === 200 && r.data.balanceAfter === 110);
    expected36 += 10;
    ok('supply grows by the minted 10 XP top-up', (await totalSupply()) === expected36);
    r = await call('POST', '/api/owner/transfer', { fromEmail: 'supply@test.local', toEmail: 'supplyref@test.local', amount: 5, pin: '1234', note: 'invisibility test' }, ownerToken);
    ok('owner transfer for the invisibility check', r.status === 200 && r.data.amount === 5);
    r = await call('GET', '/api/ledger', null, supplyRefToken);
    const invisLed = r.data.ledger.find((x) => x.kind === 'transfer_in' && Number(x.amount) === 5);
    ok('member ledger shows a neutral transfer entry (no owner/admin word)', r.status === 200 && !!invisLed && /^Transfer: received 5 XP from Supply Test/.test(invisLed.note) && !/admin|owner/i.test(invisLed.kind + ' ' + invisLed.note));
    const invisAll = r.data.ledger;
    ok('no ledger row on the member side mentions the owner/admin', invisAll.every((x) => !/admin|owner/i.test((x.kind || '') + ' ' + (x.note || ''))));
    r = await call('GET', '/api/notifications', null, supplyRefToken);
    ok('member notifications never mention the owner/admin', r.status === 200 && !/admin|owner/i.test(JSON.stringify(r.data)));
    r = await call('GET', '/api/me', null, supplyRefToken);
    ok('member /me never mentions the owner/admin', r.status === 200 && !/admin|owner/i.test(JSON.stringify(r.data)));
    const auditInv = await pool.query("SELECT detail FROM owner_actions WHERE action = 'admin_transfer' ORDER BY id DESC LIMIT 1");
    ok('owner audit log still carries the full transfer detail', auditInv.rows.length === 1 && JSON.stringify(auditInv.rows[0].detail).includes('supply@test.local') && JSON.stringify(auditInv.rows[0].detail).includes('supplyref@test.local') && JSON.stringify(auditInv.rows[0].detail).includes('invisibility test'));
    const home18 = await (await fetch(base + '/')).text();
    ok('served home HTML never mentions admin access', !/admin/i.test(home18));
    ok('owner supply card + lookup live only inside the Owner Panel', home18.indexOf('id="view-owner"') < home18.indexOf('id="oSupplyTotal"') && home18.indexOf('id="view-owner"') < home18.indexOf('id="owLookupCode"'));
    const appJs18 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('frontend never names the owner/admin to members', !/admin/i.test(appJs18));

    // 37. Login lands on the account + Gold market in the terminal
    // (owner order 2026-12-06 — third complaint: "display hi nahi hai").
    // After a successful login the view switches to the account
    // dashboard, so the Play games card is visible immediately; a
    // returning user with a valid token lands there too. Logout still
    // lands on Home with the Login form. Gold trades alongside XP and
    // BTC: live PAXG/USDT from Binance, margin in XP from the Game
    // balance converted at the live XP price, P/L in USDT credited back
    // to the Game balance in XP. Seeded:
    // gold $3,800/oz, 1 XP = 1.3333 USDT — margin 10 XP = 13.33 USDT,
    // notional at 10x = 133.30.
    const appJs19 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const home19 = await (await fetch(base + '/')).text();
    const loginRegion = appJs19.slice(appJs19.indexOf("$('loginBtn')"), appJs19.indexOf("$('loginBtn')") + 800);
    ok('login handler switches to the account view after login', loginRegion.includes("show('account')"));
    const bootRegion = appJs19.slice(appJs19.lastIndexOf("setLoggedIn(d.account);"), appJs19.lastIndexOf("setLoggedIn(d.account);") + 600);
    ok('returning user with a valid token lands on the account view', bootRegion.includes("show('account')"));
    const logoutRegion = appJs19.slice(appJs19.indexOf('function doLogout()'), appJs19.indexOf('function doLogout()') + 900);
    ok('logout still lands on Home with the Login form', logoutRegion.includes("show('home')"));
    ok('terminal has the XP / BTC / Gold market switcher', home19.includes('data-market="xp"') && home19.includes('data-market="btc"') && home19.includes('data-market="gold"'));
    ok('Gold chart label is "1 oz Gold = $X" (live price, one line)', appJs19.includes("'1 oz Gold = $' + fmt(g)"));
    ok('Gold market loads live PAXG candles (Binance klines)', appJs19.includes("if (state.tradeMarket === 'gold') loadGoldCandles();") && appJs19.includes("'/api/market-candles?symbol=PAXGUSDT'"));
    // Server: token-price carries goldUsd.
    await pool.query(
      `INSERT INTO price_cache (key, value_json, updated_at) VALUES
       ('goldusd', '{"goldUsd":3800}'::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`
    );
    const setGoldPrice = async (v) => {
      await pool.query(
        "UPDATE price_cache SET value_json = $1::jsonb, updated_at = now() WHERE key = 'goldusd'",
        [JSON.stringify({ goldUsd: v })]
      );
    };
    r = await call('GET', '/api/token-price');
    ok('token-price returns the live gold price (1 oz Gold)', r.status === 200 && r.data.goldUsd === 3800);
    r = await call('POST', '/api/owner/create-account', { name: 'Gold Test', email: 'goldtrade@test.local', phone: '03000000037', pin: '2222' }, ownerToken);
    ok('Gold test account created', r.status === 200 && !!r.data.accountId);
    const goldBase = await totalSupply();
    r = await call('POST', '/api/owner/issue-tokens', { email: 'goldtrade@test.local', amount: 100, wallet: 'atm', note: 'gold test' }, ownerToken);
    ok('Gold member funded with 100 ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/login', { email: 'goldtrade@test.local', pin: '2222' });
    ok('Gold member login works', r.status === 200 && !!r.data.token);
    const goldToken = r.data.token;
    const goldGame = async () => Number((await pool.query("SELECT game_xp FROM accounts WHERE email='goldtrade@test.local'")).rows[0].game_xp);
    r = await call('POST', '/api/move-to-game', { amount: 100, pin: '2222' }, goldToken);
    ok('Gold member moves 100 XP to Game balance', r.status === 200 && r.data.gameAfter === 100 && r.data.atmAfter === 0);
    // LONG win: entry 3800, +10% to 4180 -> P/L +13.33 USDT = +10 XP.
    let goldBefore = await goldGame();
    r = await call('POST', '/api/positions/open', { market: 'gold', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, goldToken);
    ok('Gold LONG 10x opened: margin 10 XP = 13.33 USDT @ $3800/oz', r.status === 200 && r.data.market === 'gold' && r.data.marginUsdt === 13.33 && r.data.entryPriceUsdt === 3800 && r.data.status === 'open');
    const goldLongId = r.data.positionId;
    ok('Gold margin staked from Game balance', (await goldGame()) === goldBefore - 10);
    r = await call('GET', '/api/positions', null, goldToken);
    const goldOpen = r.data.open.find((p) => p.id === goldLongId);
    ok('open Gold position carries market gold + live USDT price', !!goldOpen && goldOpen.market === 'gold' && goldOpen.currentPriceUsdt === 3800 && goldOpen.liquidationPriceUsdt === 3420);
    await setGoldPrice(4180);
    r = await call('GET', '/api/positions', null, goldToken);
    const goldLive = r.data.open.find((p) => p.id === goldLongId);
    ok('Gold LONG +10%: P/L +13.33 USDT / +10 XP / +100%', !!goldLive && goldLive.pnlUsdt === 13.33 && goldLive.pnlXp === 10 && goldLive.pnlPct === 100);
    r = await call('POST', '/api/positions/close', { positionId: goldLongId }, goldToken);
    ok('Gold LONG close credits margin + P/L (10 + 10)', r.status === 200 && r.data.pnlXp === 10 && r.data.creditXp === 20);
    ok('Game balance after Gold LONG win', (await goldGame()) === goldBefore + 10);
    // SHORT win: entry 3800, -10% to 3420 -> P/L +13.33 USDT = +10 XP.
    goldBefore = await goldGame();
    await setGoldPrice(3800);
    r = await call('POST', '/api/positions/open', { market: 'gold', direction: 'short', marginXp: 10, leverage: 10, marginMode: 'isolated' }, goldToken);
    ok('Gold SHORT 10x opened at $3800/oz', r.status === 200 && r.data.market === 'gold');
    const goldShortId = r.data.positionId;
    await setGoldPrice(3420);
    r = await call('GET', '/api/positions', null, goldToken);
    const goldShortLive = r.data.open.find((p) => p.id === goldShortId);
    ok('Gold SHORT -10%: P/L +13.33 USDT / +10 XP', !!goldShortLive && goldShortLive.pnlUsdt === 13.33 && goldShortLive.pnlXp === 10);
    r = await call('POST', '/api/positions/close', { positionId: goldShortId }, goldToken);
    ok('Gold SHORT close credits margin + P/L (10 + 10)', r.status === 200 && r.data.pnlXp === 10 && r.data.creditXp === 20);
    // TP hit (Gold LONG): entry 3800, TP 4180, price 4180 -> 'tp'.
    await setGoldPrice(3800);
    goldBefore = await goldGame();
    r = await call('POST', '/api/positions/open', { market: 'gold', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated', tp: 4180, sl: 3420 }, goldToken);
    ok('Gold LONG with TP 4180 / SL 3420 opened', r.status === 200);
    const goldTpId = r.data.positionId;
    await setGoldPrice(4180);
    r = await call('GET', '/api/positions', null, goldToken);
    const goldTpClosed = r.data.closed.find((p) => p.id === goldTpId);
    ok('Gold TP hit closes with reason tp (+10 XP)', !!goldTpClosed && goldTpClosed.closeReason === 'tp' && goldTpClosed.pnlXp === 10);
    // Isolated liquidation (Gold LONG 10x): price to 3420, margin lost.
    await setGoldPrice(3800);
    goldBefore = await goldGame();
    const rootBeforeGoldLiq = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/positions/open', { market: 'gold', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, goldToken);
    ok('Gold LONG opened for isolated liquidation', r.status === 200);
    const goldLiqId = r.data.positionId;
    await setGoldPrice(3420);
    r = await call('GET', '/api/positions', null, goldToken);
    const goldLiqClosed = r.data.closed.find((p) => p.id === goldLiqId);
    ok('Gold isolated liquidation: reason liquidation, P/L -10 XP', !!goldLiqClosed && goldLiqClosed.closeReason === 'liquidation' && goldLiqClosed.pnlXp === -10);
    ok('Game balance after Gold isolated liquidation (margin gone)', (await goldGame()) === goldBefore - 10);
    const rootAfterGoldLiq = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    ok('liquidated Gold margin goes to the house (+10 XP)', rootAfterGoldLiq === rootBeforeGoldLiq + 10);
    // Cross liquidation (Gold): fresh member, 30 XP in the Game balance,
    // LONG 10x cross, margin 10. Liq 2659.71 (margin 13.33 + Game 20 x
    // 1.3333 = 40 USDT).
    r = await call('POST', '/api/owner/create-account', { name: 'Gold Cross', email: 'goldcross@test.local', phone: '03000000038', pin: '2222' }, ownerToken);
    ok('Gold cross test account created', r.status === 200 && !!r.data.accountId);
    r = await call('POST', '/api/owner/issue-tokens', { email: 'goldcross@test.local', amount: 30, wallet: 'atm', note: 'gold cross test' }, ownerToken);
    ok('Gold cross member funded with 30 ATM', r.status === 200 && r.data.balanceAfter === 30);
    r = await call('POST', '/api/login', { email: 'goldcross@test.local', pin: '2222' });
    ok('Gold cross member login works', r.status === 200 && !!r.data.token);
    const goldCrossToken = r.data.token;
    r = await call('POST', '/api/move-to-game', { amount: 30, pin: '2222' }, goldCrossToken);
    ok('Gold cross member moves 30 XP to Game balance', r.status === 200 && r.data.gameAfter === 30 && r.data.atmAfter === 0);
    await setGoldPrice(3800);
    r = await call('POST', '/api/positions/open', { market: 'gold', direction: 'long', marginXp: 10, leverage: 10, marginMode: 'cross' }, goldCrossToken);
    ok('Gold LONG 10x Cross opened', r.status === 200);
    const goldCrossId = r.data.positionId;
    r = await call('GET', '/api/positions', null, goldCrossToken);
    const goldCrossLive = r.data.open.find((p) => p.id === goldCrossId);
    ok('Gold cross liquidation price is 2659.71', !!goldCrossLive && goldCrossLive.liquidationPriceUsdt === 2659.71);
    await setGoldPrice(2600);
    r = await call('GET', '/api/positions', null, goldCrossToken);
    const goldCrossClosed = r.data.closed.find((p) => p.id === goldCrossId);
    ok('Gold cross liquidation: reason liquidation, P/L -30 XP', !!goldCrossClosed && goldCrossClosed.closeReason === 'liquidation' && goldCrossClosed.pnlXp === -30);
    const goldCrossGame = await pool.query("SELECT game_xp FROM accounts WHERE email='goldcross@test.local'");
    ok('Gold cross liquidation wipes the Game balance to 0', Number(goldCrossGame.rows[0].game_xp) === 0);
    // Supply invariant holds after a Gold trade win + loss.
    ok('supply grows only by the minted Gold issues (100 + 30)', (await totalSupply()) === goldBase + 130);

    // 38. The games actually DISPLAY under the account (owner order
    // 2026-12-06 — third complaint): the account dashboard embeds live
    // displays — the Trade chart (same renderer as the terminal), the
    // spinning Lucky Wheel (same scripted demo as the front page), the
    // Code Breaker demo round — each with its button opening the real
    // game view. Not just buttons.
    ok('account dashboard embeds the three live game displays', home19.includes('id="dashGames"') && home19.includes('id="dashTradeChart"') && home19.includes('id="dashWheelPreview"') && home19.includes('id="dashWheelDisc"') && home19.includes('id="dashCbPreview"'));
    ok('the game displays sit inside the account view', home19.indexOf('id="view-account"') < home19.indexOf('id="dashGames"') && home19.indexOf('id="dashGames"') < home19.indexOf('id="view-trading"'));
    ok('the dashboard trade chart reuses the terminal chart renderer', appJs19.includes('function drawDashTradeChart()') && appJs19.includes('drawTerminalChart(cv)'));
    ok('the dashboard trade chart redraws when the account view opens', appJs19.includes("if (view === 'account') { loadMe(); loadTerminalChart(); drawDashTradeChart(); }"));
    ok('the wheel demo renderer is shared (front page + dashboard)', appJs19.includes("document.querySelectorAll('.wheel-preview .wheel-disc')") && appJs19.includes("[$('wheelPreviewResult'), $('dashWheelResult')]"));
    ok('the code breaker demo renderer is shared (front page + dashboard)', appJs19.includes("[$('cbPreview'), $('dashCbPreview')]"));
    ok('each dashboard display opens its real game view', home19.includes('id="dashTradeBtn"') && home19.includes('id="dashWheelBtn"') && home19.includes('id="dashCbBtn"'));

    // 39. Root account display (owner order 2026-12-06): the root
    // account (referral code EXP-6CV2E3) stands out in the Owner Panel
    // only — a gold ROOT badge + a highlighted row in the accounts
    // list, and the ROOT badge in the account detail header. It is
    // identified by its referral code, never by name. Members must
    // never be able to identify it.
    ok('owner accounts list marks the root row (badge + highlight)', appJs19.includes("a.referral_code === 'EXP-6CV2E3'") && appJs19.includes('class="root-row"') && appJs19.includes('>ROOT</span>'));
    ok('owner account detail header shows the ROOT badge', appJs19.includes("classList.toggle('root-detail', isRoot)") && appJs19.includes('badge gold">ROOT</span>'));
    const css19 = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('root badge styles exist (gold row + detail highlight)', css19.includes('tr.root-row td') && css19.includes('.root-detail'));
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const rootRow = (r.data.accounts || []).find((a) => a.referral_code === 'EXP-6CV2E3');
    ok('owner overview carries the root row the badge keys on', r.status === 200 && !!rootRow && rootRow.name === 'ABC');
    r = await call('GET', '/api/owner/account-by-code/EXP-6CV2E3', null, ownerToken);
    ok('owner can open the root account by its code (detail view)', r.status === 200 && r.data.account.referral_code === 'EXP-6CV2E3');
    // Invisibility: no member-facing surface marks the root.
    r = await call('GET', '/api/leaderboard');
    ok('public leaderboard has no ROOT marking', r.status === 200 && !/ROOT/.test(JSON.stringify(r.data)));
    r = await call('GET', '/api/me', null, goldToken);
    ok('member /me has no ROOT marking', r.status === 200 && !/ROOT/.test(JSON.stringify(r.data)));
    r = await call('GET', '/api/ledger', null, goldToken);
    ok('member ledger has no ROOT marking', r.status === 200 && !/ROOT/.test(JSON.stringify(r.data)));
    ok('served home HTML has no ROOT marking', !/ROOT/.test(home19));

    // 40. Game balance — transfer first, minimum 10 XP (owner order
    // 2026-12-06). Games and trades draw from the Game balance ONLY;
    // winnings and trade proceeds return there; the member can move
    // Game balance back to ATM anytime (no minimum).
    r = await call('POST', '/api/owner/create-account', { name: 'Game Test', email: 'game@test.local', phone: '03000000039', pin: '2222' }, ownerToken);
    ok('game test account created', r.status === 200 && !!r.data.accountId);
    const gameBase = await totalSupply();
    r = await call('POST', '/api/owner/issue-tokens', { email: 'game@test.local', amount: 100, wallet: 'atm', note: 'game test' }, ownerToken);
    ok('game member funded with 100 ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/login', { email: 'game@test.local', pin: '2222' });
    ok('game member login works', r.status === 200 && !!r.data.token);
    const gameToken = r.data.token;
    const gameBal = async () => {
      const g = await pool.query("SELECT atm_xp, cash_xp, game_xp FROM accounts WHERE email='game@test.local'");
      return { atm: Number(g.rows[0].atm_xp), cash: Number(g.rows[0].cash_xp), game: Number(g.rows[0].game_xp) };
    };
    // Transfer below 10 fails; 10+ succeeds.
    r = await call('POST', '/api/move-to-game', { amount: 9, pin: '2222' }, gameToken);
    ok('transfer below 10 XP fails', r.status === 400 && r.data.error === 'min_10_xp');
    r = await call('POST', '/api/move-to-game', { amount: 10, pin: '2222' }, gameToken);
    ok('transfer of exactly 10 XP succeeds', r.status === 200 && r.data.gameAfter === 10 && r.data.atmAfter === 90);
    ok('supply grows only by the minted 100 XP', (await totalSupply()) === gameBase + 100);
    // A game/trade with a Game balance below the stake fails with the
    // clear "transfer first" message.
    r = await call('POST', '/api/wheel', { pick: 1, bet: 20 }, gameToken);
    ok('wheel bet above the Game balance refused (transfer first)', r.status === 400 && r.data.error === 'insufficient_game');
    r = await call('POST', '/api/codebreaker/start', { stake: 20 }, gameToken);
    ok('code breaker stake above the Game balance refused', r.status === 400 && r.data.error === 'insufficient_game');
    await setXpPrice(360);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 20, leverage: 10, marginMode: 'isolated' }, gameToken);
    ok('trade margin above the Game balance refused', r.status === 400 && r.data.error === 'insufficient_game');
    // A game draws from Game, not ATM (ATM + Cash unchanged).
    const balBeforeWheel = await gameBal();
    r = await call('POST', '/api/wheel', { pick: 1, bet: 10 }, gameToken);
    ok('wheel spin draws from Game balance', r.status === 200 && typeof r.data.gameAfter === 'number');
    const balAfterWheel = await gameBal();
    ok('wheel bet did not touch ATM or Cash', balAfterWheel.atm === balBeforeWheel.atm && balAfterWheel.cash === balBeforeWheel.cash);
    // Top up so the next games are funded whatever the spin did.
    r = await call('POST', '/api/move-to-game', { amount: 50, pin: '2222' }, gameToken);
    ok('game member tops up 50 XP to Game balance', r.status === 200 && r.data.atmAfter === balAfterWheel.atm - 50);
    // Winnings return to the Game balance.
    r = await call('POST', '/api/codebreaker/start', { stake: 10 }, gameToken);
    ok('code breaker started from Game balance', r.status === 200 && !!r.data.gameId);
    const gameCbId = r.data.gameId;
    await pool.query("UPDATE code_breaker_games SET secret = '2468' WHERE id = $1", [gameCbId]);
    const balBeforeCbWin = await gameBal();
    r = await call('POST', '/api/codebreaker/guess', { gameId: gameCbId, guess: '2468' }, gameToken);
    ok('code breaker win pays 5x back to Game balance', r.status === 200 && r.data.status === 'won' && r.data.payout === 50 && r.data.gameAfter === balBeforeCbWin.game + 50);
    const balAfterCbWin = await gameBal();
    ok('code breaker win did not touch ATM', balAfterCbWin.atm === balBeforeCbWin.atm);
    // Trade proceeds return to the Game balance.
    await setXpPrice(360);
    const balBeforeTrade = await gameBal();
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, gameToken);
    ok('trade opened from Game balance', r.status === 200 && !!r.data.positionId);
    const gameTradeId = r.data.positionId;
    const balAfterOpen = await gameBal();
    ok('trade margin debited from Game balance only', balAfterOpen.game === balBeforeTrade.game - 10 && balAfterOpen.atm === balBeforeTrade.atm);
    await setXpPrice(396);
    r = await call('POST', '/api/positions/close', { positionId: gameTradeId }, gameToken);
    ok('trade close credits margin + P/L to Game balance', r.status === 200 && r.data.pnlXp === 9.09 && r.data.creditXp === 19.09 && (await gameBal()).game === balBeforeTrade.game + 9.09);
    // Return transfer works (no minimum).
    const balBeforeBack = await gameBal();
    r = await call('POST', '/api/move-from-game', { amount: 5, pin: '2222' }, gameToken);
    ok('return transfer of 5 XP works (no minimum)', r.status === 200 && r.data.gameAfter === balBeforeBack.game - 5 && r.data.atmAfter === balBeforeBack.atm + 5);
    // Client: the game views show the Game balance + transfer form.
    ok('game views show the Game balance + transfer form', home19.includes('gb-balance') && home19.includes('gb-to-amt') && home19.includes('gb-to-btn') && home19.includes('gb-back-btn') && home19.includes('id="tGame"'));
    ok('account dashboard shows the Game balance row', appJs19.includes('Game balance</span><b>'));
    ok('supply stays put after the full Game sequence', (await totalSupply()) === gameBase + 100);

    // 41. Owner can delete any member's account (owner order 2026-12-06).
    // Open positions close at the current price and the full ATM + Cash
    // + Game balance returns to the house — the total supply never
    // moves. The root can NEVER be deleted. Sessions are invalidated;
    // referred accounts stay intact; the freed email can register again.
    r = await call('POST', '/api/owner/create-account', { name: 'Delete Test', email: 'del@test.local', phone: '03000000040', pin: '2222' }, ownerToken);
    ok('delete test account created', r.status === 200 && !!r.data.accountId);
    const delId = r.data.accountId;
    const delBase = await totalSupply();
    r = await call('POST', '/api/owner/issue-tokens', { email: 'del@test.local', amount: 100, wallet: 'atm', note: 'delete test' }, ownerToken);
    ok('delete member funded with 100 ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/login', { email: 'del@test.local', pin: '2222' });
    ok('delete member login works', r.status === 200 && !!r.data.token);
    const delToken = r.data.token;
    // Fund the Game balance + open a position, so the delete must settle it.
    r = await call('POST', '/api/move-to-game', { amount: 50, pin: '2222' }, delToken);
    ok('delete member moves 50 XP to Game balance', r.status === 200 && r.data.gameAfter === 50);
    await setXpPrice(360);
    r = await call('POST', '/api/positions/open', { direction: 'long', marginXp: 10, leverage: 10, marginMode: 'isolated' }, delToken);
    ok('delete member opens a position (margin 10 from Game)', r.status === 200 && !!r.data.positionId);
    ok('supply grows only by the minted 100 XP', (await totalSupply()) === delBase + 100);
    // Guards: member token and no session cannot delete.
    r = await call('POST', '/api/owner/delete-account', { accountId: delId }, delToken);
    ok('member token cannot delete (403)', r.status === 403 && r.data.error === 'owner_forbidden');
    r = await call('POST', '/api/owner/delete-account', { accountId: delId });
    ok('delete without a session is refused (401)', r.status === 401);
    r = await call('POST', '/api/owner/delete-account', { accountId: 999999 }, ownerToken);
    ok('delete of an unknown account is 404', r.status === 404 && r.data.error === 'account_not_found');
    // The root can never be deleted.
    const rootIdRow = await pool.query("SELECT id FROM accounts WHERE referral_code = 'EXP-6CV2E3'");
    r = await call('POST', '/api/owner/delete-account', { accountId: rootIdRow.rows[0].id }, ownerToken);
    ok('root account can never be deleted', r.status === 400 && r.data.error === 'root_delete_forbidden');
    // Move the price so the open position has a P/L to settle, then delete.
    await setXpPrice(396);
    const rootAtmBeforeDel = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/owner/delete-account', { accountId: delId }, ownerToken);
    ok('owner deletes the member account', r.status === 200 && r.data.name === 'Delete Test' && r.data.email === 'del@test.local' && r.data.positionsClosed === 1);
    // Member wealth: ATM 50 + Cash 0 + Game (50 - 10 margin + 19.09 close = 59.09) = 109.09.
    // The house pays the +9.09 win and receives the 109.09 back — net +100.
    const rootAtmAfterDel = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    ok('delete returns the full balances to the house (net +100)', r.data.totalReturned === 109.09 && Math.round((rootAtmAfterDel - rootAtmBeforeDel) * 100) / 100 === 100);
    ok('supply stays put after the delete', (await totalSupply()) === delBase + 100);
    const delGone = await pool.query("SELECT id FROM accounts WHERE email = 'del@test.local'");
    ok('deleted account no longer exists', delGone.rows.length === 0);
    const delSess = await pool.query('SELECT COUNT(*) AS n FROM sessions WHERE account_id = $1', [delId]);
    ok('deleted account sessions are invalidated', Number(delSess.rows[0].n) === 0);
    r = await call('GET', '/api/me', null, delToken);
    ok('deleted account token is dead (login fails)', r.status === 401);
    const delAudit = await pool.query("SELECT detail FROM owner_actions WHERE action = 'delete_account' ORDER BY id DESC LIMIT 1");
    ok('delete is audit-logged with name/email/referral + balances', delAudit.rows.length === 1 && JSON.stringify(delAudit.rows[0].detail).includes('del@test.local') && JSON.stringify(delAudit.rows[0].detail).includes('109.09'));
    // The freed email can register again.
    r = await call('POST', '/api/register', { name: 'Delete Test 2', email: 'del@test.local', phone: '03000000041', pin: '2222', referralCode: 'EXP-6CV2E3', channel: 'sms' });
    ok('freed email can register again', r.status === 200 && !!r.data.accountId);
    // Referred accounts stay intact when their referrer is deleted.
    r = await call('POST', '/api/owner/create-account', { name: 'Referrer Gone', email: 'refgone@test.local', phone: '03000000042', pin: '2222' }, ownerToken);
    ok('referrer account created', r.status === 200 && !!r.data.accountId);
    const refGoneId = r.data.accountId;
    const refGoneCode = (await pool.query("SELECT referral_code FROM accounts WHERE email='refgone@test.local'")).rows[0].referral_code;
    r = await call('POST', '/api/register', { name: 'Referred Stays', email: 'refstays@test.local', phone: '03000000043', pin: '2222', referralCode: refGoneCode, channel: 'sms' });
    ok('referred account registered under the referrer', r.status === 200 && !!r.data.accountId);
    const refStaysCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='refstays@test.local')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'refstays@test.local', code: refStaysCode });
    ok('referred account verified', r.status === 200 && r.data.verified === true);
    r = await call('POST', '/api/owner/delete-account', { accountId: refGoneId }, ownerToken);
    ok('referrer deleted', r.status === 200);
    const refStays = await pool.query("SELECT referred_by_id FROM accounts WHERE email='refstays@test.local'");
    ok('referred account stays intact (referral link cleared, no bonus re-issued)', refStays.rows.length === 1 && refStays.rows[0].referred_by_id === null);
    // Client: the Delete button is on every member row (never on root).
    ok('owner accounts list has a Delete button per member row', appJs19.includes('data-delete-account') && appJs19.includes('Confirm delete?'));
    ok('owner panel has the duplicate-email flag box', home19.includes('id="ownerDupEmails"'));

    // 42. One email = one account (owner order 2026-12-06). Emails are
    // normalized (trim + lowercase) at registration, owner
    // create-account and login; a second account on the same email in
    // any casing is refused with "email already in use".
    r = await call('POST', '/api/register', { name: 'Case Test', email: 'CaseTest@Example.com', phone: '03000000044', pin: '2222', referralCode: 'EXP-6CV2E3', channel: 'sms' });
    ok('mixed-case email registers (stored normalized)', r.status === 200 && !!r.data.accountId);
    const caseCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='casetest@example.com')
       AND purpose = 'register' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/verify', { email: 'CASETEST@EXAMPLE.COM', code: caseCode });
    ok('verify works with any email casing', r.status === 200 && r.data.verified === true);
    r = await call('POST', '/api/register', { name: 'Case Test 2', email: 'casetest@example.com', phone: '03000000045', pin: '2222', referralCode: 'EXP-6CV2E3', channel: 'sms' });
    ok('same email in lower case refused (email already in use)', r.status === 400 && r.data.error === 'email_exists');
    r = await call('POST', '/api/register', { name: 'Case Test 3', email: '  CaseTest@Example.com  ', phone: '03000000046', pin: '2222', referralCode: 'EXP-6CV2E3', channel: 'sms' });
    ok('same email with spaces refused (email already in use)', r.status === 400 && r.data.error === 'email_exists');
    r = await call('POST', '/api/owner/create-account', { name: 'Case Owner', email: 'CASETEST@example.com', phone: '03000000047', pin: '2222' }, ownerToken);
    ok('owner create-account with a duplicate normalized email refused', r.status === 400 && r.data.error === 'email_exists');
    r = await call('POST', '/api/login', { email: 'CASETEST@EXAMPLE.COM', pin: '2222' });
    ok('login works with any email casing', r.status === 200 && !!r.data.token);
    // The owner panel flags existing case-insensitive duplicates.
    ok('owner panel flags duplicate emails (case-insensitive groups)', appJs19.includes('ownerDupEmails') && appJs19.includes('dupGroups') && appJs19.includes('Duplicate emails'));

    // 43. Gold is the default trade chart (owner order 2026-12-06):
    // the trade live chart under the account was a dead flat line — the
    // XP candle history is 18/18 flat 1h candles split across the 6 Dec
    // repricing step (11 x 66.47, 7 x 368.21), so it never moves. Gold is
    // now the default market: the terminal and the account dashboard
    // chart open on live PAXG/USDT candles from Binance (100 real
    // klines with volume), with volume bars, a live price line and 24h
    // high/low/change. The market switcher stays (XP/BTC/Gold);
    // switching re-draws with that market's real candles; the 30s poll
    // keeps the account chart and the 24h labels live.
    const appJs20 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const home20 = await (await fetch(base + '/')).text();
    ok('Gold is the default terminal market', appJs20.includes("state.tradeMarket = 'gold';") && !appJs20.includes("state.tradeMarket = 'xp';"));
    const goldBtn = home20.slice(home20.indexOf('data-market="gold"') - 80, home20.indexOf('data-market="gold"'));
    ok('Gold market button is the active default', goldBtn.includes('active'));
    const xpBtn = home20.slice(home20.indexOf('data-market="xp"') - 80, home20.indexOf('data-market="xp"'));
    ok('XP market button is not the active default', !xpBtn.includes('active'));
    ok('trade heading is market-neutral (Gold is the default market)', home20.includes('<h2>Trade</h2>') && !home20.includes('<h2>Trade XP</h2>'));
    ok('terminal price label defaults to Gold', home20.includes('id="tPriceLabel">1 oz Gold price<') && home20.includes('id="tUsdLabel">1 oz Gold (USDT)<'));
    ok('dashboard trade display defaults to Gold', home20.includes('Live Gold candles') && home20.includes('>Trade Gold<'));
    const showAcct = appJs20.slice(appJs20.indexOf("if (view === 'account')"), appJs20.indexOf("if (view === 'account')") + 120);
    ok('account view fetches the current market candles on open', showAcct.includes('loadTerminalChart()') && showAcct.includes('drawDashTradeChart()'));
    const stmRegion = appJs20.slice(appJs20.indexOf('function setTradeMarket'), appJs20.indexOf('function setTradeMarket') + 500);
    ok('switching markets re-draws the chart with the new market candles', stmRegion.includes('loadTerminalChart()') && stmRegion.includes('drawDashTradeChart()'));
    const lmcRegion = appJs20.slice(appJs20.indexOf('async function loadMarketCandles'), appJs20.indexOf('function updateMarketNote'));
    ok('30s scene refresh keeps the trade candle cache + 24h labels live', lmcRegion.includes('state.goldCandles') && lmcRegion.includes('state.btcCandles') && lmcRegion.includes('updateTradePrices()'));
    ok('chart renderer draws volume bars', appJs20.includes('Volume bars') && appJs20.includes('volH') && appJs20.includes('maxV'));
    ok('timeframe default matches the highlighted 15m button', appJs20.includes("state.tradeTf = '15m';"));
    ok('30s poll re-renders the terminal chart', appJs20.includes('posPoll = setInterval(() => { loadTerminalChart(); loadPositions(); }, 30000)'));
    const dtcRegion = appJs20.slice(appJs20.indexOf('function drawTerminalChart'), appJs20.indexOf('function drawTerminalChart') + 900);
    ok('terminal chart draws Gold with real PAXG candles + $ axis', dtcRegion.includes("state.tradeMarket === 'gold'") && dtcRegion.includes('state.goldCandles') && dtcRegion.includes("'$' + fmt(v)"));
    r = await call('GET', '/api/market-candles?symbol=PAXGUSDT');
    const paxg = r.data;
    const paxgReal = r.status === 200 && ((paxg.mode === 'candles' && Array.isArray(paxg.candles) && paxg.candles.length >= 2 && paxg.candles[paxg.candles.length - 1].c > 3000 && (paxg.candles[paxg.candles.length - 1].v || 0) > 0) || (paxg.mode === 'line' && Array.isArray(paxg.prices) && paxg.prices.length >= 1 && paxg.prices[paxg.prices.length - 1].p > 3000));
    ok('PAXG candles endpoint returns real gold data (Binance klines or live line)', paxgReal);

    // 44. Real Lucky Wheel game view has a VISIBLE SPINNING wheel (owner
    // order 2026-12-07 — screenshot proof): the Lucky Wheel tab had only
    // number buttons 0–9, a bet input and a Spin button — no wheel at
    // all. The front-page/dashboard PREVIEW wheels existed, but the real
    // game showed nothing spinning. Fix: the same disc (gold border, red
    // pin, 10x hub, numbers 0–9) now sits in the game view, visible the
    // moment the tab opens, and spins to the SERVER's result number.
    const home21 = await (await fetch(base + '/')).text();
    const viewWheelAt = home21.indexOf('id="view-wheel"');
    ok('game view contains the wheel disc before the number grid', viewWheelAt >= 0 && home21.indexOf('id="wheelGame"') > viewWheelAt && home21.indexOf('id="wheelGameDisc"') > viewWheelAt && home21.indexOf('id="wheelGame"') < home21.indexOf('id="wheelGrid"'));
    ok('game wheel has the same look (10x hub + red pin)', home21.includes('id="wheelGameDisc"') && home21.includes('<div class="wp-hub">10×</div>') && home21.includes('<div class="wp-pin"></div>'));
    const appJs21 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok('shared wheel helpers exist (one disc builder + one angle computer)', appJs21.includes('function buildWheelDisc(disc)') && appJs21.includes('function wheelNextAngle(n, currentAngle, extraTurns)') && appJs21.includes('function markWheelLanded(disc, n)'));
    ok('game disc is built at load so the wheel is visible on tab open', appJs21.includes("buildWheelDisc($('wheelGameDisc'))"));
    ok('spin spins the game wheel to the SERVER result number', appJs21.includes('spinGameWheelTo(d.result)') && appJs21.includes('function spinGameWheelTo(n)') && appJs21.includes("wheelNextAngle(n, wheelGameAngle, 2)"));
    ok('spin button locks during a spin and the result shows when the pin lands', appJs21.includes('wheelSpinning = true') && appJs21.includes("$('spinBtn').disabled = true") && appJs21.includes('setTimeout(settle, 1450)'));
    ok('reduced motion snaps the wheel to the result with no animation', appJs21.includes("disc.style.transition = 'none'") && appJs21.includes('if (reducedMotion()) settle();'));
    ok('demo preview still spins only its own discs (never the game wheel)', appJs21.includes("document.querySelectorAll('.wheel-preview .wheel-disc')") && !appJs21.includes("'.wheel-game .wheel-disc'") && appJs21.includes('WHEEL_PREVIEW_SEQ'));
    ok('wheel API is still called exactly once (the spin handler)', appJs21.split("'/api/wheel'").length - 1 === 1);
    const stylesCss21 = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    ok('game wheel shares the preview wheel styles', stylesCss21.includes('.wheel-game .wheel-disc') && stylesCss21.includes('.wheel-game .wp-num') && stylesCss21.includes('.wheel-game .wp-pin') && stylesCss21.includes('.wheel-game .wp-hub'));

    // 45. Trade XP terminal chart actually DISPLAYS (owner order
    // 2026-12-07 — "Isi tarah trade chart bhi"): the terminal had a
    // chart canvas and a draw path, but the owner saw no chart. Root
    // causes found by reproducing the real flow in a DOM harness:
    // (a) the BTC market button threw — updateTradePrices sliced the
    // /api/market-candles RESPONSE OBJECT as if it were the candle
    // array, so the chart never switched and the 30s refresh died;
    // (b) the boot painted the flat XP line (51 candles, 2 distinct
    // closes) onto the terminal canvas, so a slow/failed Gold load
    // left the user staring at a flat line; (c) the candle loaders
    // swallowed fetch failures and never drew, and loadTerminal waited
    // for the live price fetch before drawing anything. Fixes: the
    // BTC branch reads the response object's candles, the terminal
    // draws from the boot-cached candles the moment the tab opens,
    // the loaders always draw (live price line + honest note when the
    // fetch fails), and the XP line is painted only when XP is the
    // active market.
    const viewTradingAt = home21.indexOf('id="view-trading"');
    ok('trading view contains the terminal chart canvas', viewTradingAt >= 0 && home21.indexOf('id="xpChart"') > viewTradingAt);
    ok('terminal chart draws the moment the tab opens, from cached candles', appJs21.includes('drawTerminalChart();\n    loadTerminalChart();\n    await loadPrices();'));
    ok('BTC market switch reads the response object candles (no list.slice throw)', appJs21.includes("const d = state.market && state.market.BTCUSDT;") && appJs21.includes('d.candles.slice(-96)') && !appJs21.includes('const list = (state.market && state.market.BTCUSDT) || [];'));
    ok('BTC loader reads the response object like the Gold loader', appJs21.includes("if (d0 && d0.mode === 'candles' && d0.candles && d0.candles.length) list = d0.candles;"));
    ok('candle loaders always draw, even when the fetch fails', (appJs21.split('// Always draw — even when the fetch failed').length - 1) === 2);
    ok('boot does not paint the flat XP line onto the terminal canvas', appJs21.includes("if (state.tradeMarket === 'xp') drawXpChart(state.xpCandles, d.currentPricePkr);"));
    r = await call('GET', '/api/market-candles?symbol=BTCUSDT');
    const btcSw = r.data;
    const btcReal = r.status === 200 && btcSw.mode === 'candles' && Array.isArray(btcSw.candles) && btcSw.candles.length >= 2 && btcSw.candles[btcSw.candles.length - 1].c > 10000 && (btcSw.candles[btcSw.candles.length - 1].v || 0) > 0;
    ok('BTC candles endpoint returns real BTC data for the market switch', btcReal);

    // 46. Withdraw from Cash OR Game balance (owner order 2026-12-07).
    // The member picks the source on the Withdraw page; same rules for
    // both (min 30 XP, 0.2 XP fee, USDT wallet, PIN + OTP + owner
    // approval); the chosen balance is debited, the other is untouched;
    // the withdrawn XP still credits the root account, so the total
    // supply never moves.
    r = await call('POST', '/api/owner/create-account', { name: 'Withdraw Game', email: 'wg@test.local', phone: '03000000044', pin: '2222' }, ownerToken);
    ok('game-withdrawal test account created', r.status === 200 && !!r.data.accountId);
    const wgBase = await totalSupply();
    r = await call('POST', '/api/owner/issue-tokens', { email: 'wg@test.local', amount: 100, wallet: 'atm', note: 'withdraw game test' }, ownerToken);
    ok('game-withdrawal member funded with 100 ATM', r.status === 200 && r.data.balanceAfter === 100);
    r = await call('POST', '/api/login', { email: 'wg@test.local', pin: '2222' });
    ok('game-withdrawal member login works', r.status === 200 && !!r.data.token);
    const wgToken = r.data.token;
    const wgBal = async () => {
      const g = await pool.query("SELECT atm_xp, cash_xp, game_xp FROM accounts WHERE email='wg@test.local'");
      return { atm: Number(g.rows[0].atm_xp), cash: Number(g.rows[0].cash_xp), game: Number(g.rows[0].game_xp) };
    };
    r = await call('POST', '/api/move-to-game', { amount: 50, pin: '2222' }, wgToken);
    ok('withdrawal member moves 50 XP to Game balance', r.status === 200 && r.data.gameAfter === 50 && r.data.atmAfter === 50);
    // Game withdrawal works when Game >= 30 even though Cash is 0.
    r = await call('POST', '/api/withdraw', { source: 'game', walletAddress: ALI_WALLET, amount: 30, pin: '2222' }, wgToken);
    ok('withdraw from Game succeeds when Game >= 30 even if Cash is 0', r.status === 200 && r.data.status === 'awaiting_member_otp');
    // Too much from Game is refused with the Game message.
    r = await call('POST', '/api/withdraw', { source: 'game', walletAddress: ALI_WALLET, amount: 200, pin: '2222' }, wgToken);
    ok('withdraw from Game above the Game balance refused', r.status === 400 && r.data.error === 'insufficient_game_balance');
    // Cash is 0, so a Cash withdrawal is refused with the Cash message.
    r = await call('POST', '/api/withdraw', { source: 'cash', walletAddress: ALI_WALLET, amount: 30, pin: '2222' }, wgToken);
    ok('withdraw from Cash with no Cash refused', r.status === 400 && r.data.error === 'insufficient_cash');
    // An unknown source is refused.
    r = await call('POST', '/api/withdraw', { source: 'atm', walletAddress: ALI_WALLET, amount: 30, pin: '2222' }, wgToken);
    ok('withdraw with an unknown source refused', r.status === 400 && r.data.error === 'source_invalid');
    // Confirm the Game withdrawal OTP, then approve it.
    const wgCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='wg@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'wg@test.local', code: wgCode }, wgToken);
    ok('Game withdrawal OTP places it as pending', r.status === 200 && r.data.status === 'pending');
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    const wgInOverview = r.data.pendingWithdrawals.find((w) => w.account_number === ALI_WALLET && Number(w.amount_xp) === 30 && w.status === 'pending');
    ok('owner panel shows the Game source on the pending request', !!wgInOverview && wgInOverview.source === 'game');
    const rootBeforeWg = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: wgInOverview.id }, ownerToken);
    ok('Game withdrawal approved and sent', r.status === 200 && r.data.status === 'sent' && r.data.source === 'game' && r.data.feeXp === 0.2 && r.data.netXp === 29.8);
    const wgAfterGame = await wgBal();
    ok('Game withdrawal debited Game only (Game 50 - 30, Cash 0, ATM 50)', wgAfterGame.game === 20 && wgAfterGame.cash === 0 && wgAfterGame.atm === 50);
    const rootAfterWg = Number((await pool.query("SELECT atm_xp FROM accounts WHERE email='root@test.local'")).rows[0].atm_xp);
    ok('Game withdrawal credited to root ATM', rootAfterWg === rootBeforeWg + 30);
    r = await call('GET', '/api/withdrawals', null, wgToken);
    ok('member sees the Game source on the sent withdrawal', r.data.withdrawals.some((w) => w.source === 'game' && w.status === 'sent' && Number(w.amount_xp) === 30));
    ok('supply stays put after a Game withdrawal', (await totalSupply()) === wgBase + 100);
    // Cash still works as before: fund Cash, withdraw, approve.
    r = await call('POST', '/api/owner/issue-tokens', { email: 'wg@test.local', amount: 30, wallet: 'cash', note: 'cash withdraw test' }, ownerToken);
    ok('cash funded for the Cash withdrawal', r.status === 200 && r.data.balanceAfter === 30);
    r = await call('POST', '/api/withdraw', { source: 'cash', walletAddress: ALI_WALLET, amount: 30, pin: '2222' }, wgToken);
    ok('withdraw from Cash still works as before', r.status === 200 && r.data.status === 'awaiting_member_otp');
    const wgCashCode = (await pool.query(
      `SELECT code FROM verification_codes WHERE account_id = (SELECT id FROM accounts WHERE email='wg@test.local')
       AND purpose = 'withdrawal' AND used = FALSE ORDER BY created_at DESC LIMIT 1`
    )).rows[0].code;
    r = await call('POST', '/api/withdraw/confirm', { email: 'wg@test.local', code: wgCashCode }, wgToken);
    ok('Cash withdrawal OTP places it as pending', r.status === 200 && r.data.status === 'pending');
    const wgCashWd = await pool.query(
      "SELECT id FROM withdrawals WHERE account_id = (SELECT id FROM accounts WHERE email='wg@test.local') AND source = 'cash' ORDER BY id DESC LIMIT 1"
    );
    r = await call('POST', '/api/owner/approve-withdrawal', { withdrawalId: wgCashWd.rows[0].id }, ownerToken);
    ok('Cash withdrawal approved and sent', r.status === 200 && r.data.status === 'sent' && r.data.source === 'cash');
    const wgAfterCash = await wgBal();
    ok('Cash withdrawal debited Cash only (Cash 30 - 30, Game 20)', wgAfterCash.cash === 0 && wgAfterCash.game === 20 && wgAfterCash.atm === 50);
    ok('supply stays put after a Cash withdrawal', (await totalSupply()) === wgBase + 130);
    r = await call('GET', '/api/owner/overview', null, ownerToken);
    // The USD total moves with the live XP price (later sections set it
    // to 396), so compare it against the stored amounts, not a fixed sum.
    const todayUsdDb = await pool.query("SELECT COALESCE(SUM(amount_usd),0) AS s FROM withdrawals WHERE status = 'sent'");
    ok('today withdrawals split by source (Cash 180, Game 30)', Number(r.data.todayWithdrawals.sentCashXp) === 180 && Number(r.data.todayWithdrawals.sentGameXp) === 30 && r.data.todayWithdrawals.sentCount === 7 && Number(r.data.todayWithdrawals.sentXp) === 210 && Math.abs(Number(r.data.todayWithdrawals.sentUsd) - Number(todayUsdDb.rows[0].s)) < 0.01);
    // The Withdraw page shows both balances + the source picker.
    ok('withdraw page shows Cash + Game balances and the source picker', home21.includes('id="wdCashBal"') && home21.includes('id="wdGameBal"') && home21.includes('name="wdSource"'));
    ok('withdraw page sends the chosen source', appJs21.includes("source: (document.querySelector('input[name=\"wdSource\"]:checked')"));
    ok('withdraw list and owner panel label the source', appJs21.includes("w.source === 'game' ? 'Game' : 'Cash'"));

    console.log('\nSMOKE TEST DONE: ' + passed + ' passed, ' + skipped + ' skipped.');
  } finally {
    server.close();
  }
}

main().catch((e) => {
  console.error('\nSMOKE TEST FAILED:', e && e.message ? e.message : e);
  process.exit(1);
});
