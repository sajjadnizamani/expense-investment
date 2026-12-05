// Expense Investment — frontend. The hidden panel is the Owner panel,
// opened only by tapping the title 5 times.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => (n === null || n === undefined || isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));
  const state = {
    token: localStorage.getItem('xp_token') || null,
    ownerToken: sessionStorage.getItem('xp_owner_token') || null,
    account: null,
    me: null,
    xp: null,
    gold: null,
    wheelPick: null,
  };

  function msg(text, ok) {
    const el = $('msg');
    el.style.display = 'block';
    el.textContent = text;
    el.className = 'notice' + (ok === false ? '' : ' green');
    if (ok === false) el.classList.remove('green');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => { el.style.display = 'none'; }, 6000);
  }
  function errText(e, fallback) {
    if (e && e.error) {
      const map = {
        login_failed: 'Login failed — wrong email or PIN.',
        wrong_pin: 'Wrong PIN.',
        account_blocked: 'This account is blocked after 5 wrong PIN tries. The owner must unblock it.',
        ip_blocked: 'This device is blocked after 5 wrong PIN tries. The owner must unblock it.',
        account_suspended: 'This account is suspended.',
        account_ended: 'This account life has ended (15-referral milestone). A new account is needed.',
        account_not_active: 'This account is not active.',
        referral_required: 'A referral code is required to register.',
        referral_invalid: 'That referral code is not valid.',
        email_exists: 'An account with this email already exists.',
        code_wrong: 'Wrong code. Try again.',
        code_expired: 'No valid code — send a new code.',
        min_30_xp: 'Minimum is 30 XP.',
        min_10_xp: 'Minimum is 10 XP.',
        min_1_xp: 'Minimum is 1 XP.',
        min_bet_2: 'Minimum bet is 2 XP.',
        min_01_gram: 'Minimum is 0.1 gram.',
        insufficient_atm: 'Not enough XP in ATM.',
        insufficient_cash: 'Not enough XP in Cash.',
        insufficient_xp: 'Not enough XP in total.',
        insufficient_gold: 'Not enough gold held.',
        insufficient_for_fee: 'Not enough XP — the one-time 15 XP fee also applies.',
        recipient_not_found: 'No account with that referral code or email.',
        recipient_not_active: 'The receiver account is not active.',
        cannot_send_self: 'You cannot send XP to yourself.',
        price_unavailable: 'Live price is unavailable right now. Try again in a minute.',
        gold_unavailable: 'Live gold price is unavailable right now.',
        owner_pin_not_set: 'Owner PIN is not set yet. Set it in the hosting environment first (see DEPLOY.md).',
        otp_wrong: 'Wrong code.',
        otp_expired: 'That code has expired.',
        already_decided: 'This request was already decided.',
        rate_limited: 'Too many requests — wait a minute.',
      };
      return map[e.error] || e.error;
    }
    return fallback || 'Something went wrong.';
  }

  async function api(path, opts) {
    const o = opts || {};
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (o.owner && state.ownerToken) headers.Authorization = 'Bearer ' + state.ownerToken;
    let res;
    try {
      res = await fetch(path, { method: o.method || 'GET', headers, body: o.body ? JSON.stringify(o.body) : undefined });
    } catch (e) {
      throw { error: 'network', message: String(e && e.message || e) };
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* ignore */ }
    if (!res.ok || data.ok === false) throw data && data.error ? data : { error: 'server_error' };
    return data;
  }

  function show(view) {
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const el = $('view-' + view);
    if (el) el.classList.add('active');
    document.querySelectorAll('#navTabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    if (view === 'account') loadMe();
    if (view === 'wallet') loadMe();
    if (view === 'trading') loadGold();
    if (view === 'referral') loadMe();
    if (view === 'withdraw') loadWithdrawals();
    window.scrollTo({ top: 0 });
  }

  document.querySelectorAll('#navTabs button').forEach((b) => {
    b.addEventListener('click', () => show(b.dataset.view));
  });

  // ---------- prices ----------
  async function loadPrices() {
    try {
      const xp = await api('/api/token-price');
      state.xp = xp;
      $('xpPriceText').textContent = xp.xpPkr ? ('1 XP = ' + fmt(xp.xpPkr) + ' PKR') : 'XP price unavailable';
      $('xpPill').classList.toggle('stale', !!xp.stale);
      $('homeXpPrice').textContent = xp.xpPkr ? fmt(xp.xpPkr) + ' PKR' : '—';
      $('priceNote').textContent = xp.stale ? 'Showing the last saved price (live source unreachable).' : '';
    } catch (e) { /* keep placeholders */ }
    try {
      const g = await api('/api/gold-market');
      state.gold = g;
      $('homeGold').textContent = g.usdPerOz ? ('$' + fmt(g.usdPerOz)) : '—';
      $('homeGoldXp').textContent = g.xpPerGram ? fmt(g.xpPerGram) + ' XP' : '—';
      $('tGold').textContent = g.usdPerOz ? ('$' + fmt(g.usdPerOz)) : '—';
      $('tXpGram').textContent = g.xpPerGram ? fmt(g.xpPerGram) + ' XP' : '—';
      if (g.candles && g.candles.length) drawChart(g.candles);
      $('tNote').textContent = g.historyGrowing
        ? 'Candles are built from live spot prices sampled by this server; history is still growing.'
        : 'Live candles from prices sampled by this server.' + (g.stale ? ' (showing last saved values)' : '');
    } catch (e) { /* keep placeholders */ }
    renderTicker();
  }

  // ---------- live ticker (demo-style scrolling bar) ----------
  function renderTicker() {
    const track = $('tickerTrack');
    if (!track) return;
    let items = '<span>1 XP = 1 YUAN + Rs 25</span><span>REFERRAL BONUS <b>10 XP PER VERIFIED REFERRAL</b></span><span>LUCKY WHEEL PAYS <b class="g">10×</b></span><span>15 REFERRALS = <b>BONUS + INVESTMENT BACK</b></span>';
    if (state.xp && state.xp.xpPkr) items = '<span>XP LIVE <b>Rs ' + fmt(state.xp.xpPkr) + '</b></span>' + items;
    if (state.gold && state.gold.usdPerOz) items += '<span>GOLD <b class="g">$' + fmt(state.gold.usdPerOz) + '</b> / OZ</span>';
    if (state.gold && state.gold.xpPerGram) items += '<span>GOLD <b>' + fmt(state.gold.xpPerGram) + ' XP / G</b></span>';
    track.innerHTML = items + items;
  }

  function drawChart(candles) {
    const cv = $('goldChart');
    if (!cv) return;
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    if (candles.length < 2) {
      ctx.fillStyle = '#9fd8ef';
      ctx.font = '14px sans-serif';
      ctx.fillText('Collecting live prices — candles appear as history grows.', 12, H / 2);
      return;
    }
    let lo = Infinity, hi = -Infinity;
    candles.forEach((c) => { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });
    const pad = (hi - lo) * 0.1 || 1;
    lo -= pad; hi += pad;
    const bw = W / candles.length;
    candles.forEach((c, i) => {
      const x = i * bw + bw / 2;
      const y = (v) => H - ((v - lo) / (hi - lo)) * (H - 16) - 8;
      const up = c.c >= c.o;
      ctx.strokeStyle = up ? '#00a862' : '#e63946';
      ctx.fillStyle = up ? '#00a862' : '#e63946';
      ctx.beginPath(); ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l)); ctx.stroke();
      const top = y(Math.max(c.o, c.c)), hgt = Math.max(2, Math.abs(y(c.o) - y(c.c)));
      ctx.fillRect(x - Math.max(2, bw * 0.28), top, Math.max(4, bw * 0.56), hgt);
    });
  }

  // ---------- auth ----------
  function setLoggedIn(account) {
    state.account = account;
    $('loginBox').style.display = 'none';
    $('registerBox').style.display = 'none';
    $('accountChip').style.display = 'block';
    $('chipName').textContent = account.name;
    $('chipEmail').textContent = account.email + ' • ' + account.referralCode;
    $('authTitle').textContent = 'Your account';
  }
  function setLoggedOut() {
    state.account = null;
    state.token = null;
    localStorage.removeItem('xp_token');
    $('loginBox').style.display = 'block';
    $('registerBox').style.display = 'none';
    $('accountChip').style.display = 'none';
    $('authTitle').textContent = 'Login';
  }

  $('showRegister').addEventListener('click', (e) => {
    e.preventDefault();
    $('loginBox').style.display = 'none';
    $('registerBox').style.display = 'block';
  });
  $('showLogin').addEventListener('click', (e) => {
    e.preventDefault();
    $('registerBox').style.display = 'none';
    $('loginBox').style.display = 'block';
  });
  $('logoutBtn').addEventListener('click', () => { setLoggedOut(); msg('Logged out.'); });

  $('loginBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/login', { method: 'POST', body: { email: $('loginEmail').value, pin: $('loginPin').value } });
      state.token = d.token;
      localStorage.setItem('xp_token', d.token);
      setLoggedIn(d.account);
      msg('Welcome, ' + d.account.name + '.');
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });

  $('registerBtn').addEventListener('click', async () => {
    try {
      await api('/api/register', {
        method: 'POST',
        body: {
          name: $('regName').value, email: $('regEmail').value, phone: $('regPhone').value,
          pin: $('regPin').value, referralCode: $('regRef').value, channel: $('regChannel').value,
        },
      });
      msg('Registered. Your 6-digit code will be forwarded to you — enter it on the Verify page.');
      $('verifyEmail').value = $('regEmail').value;
      show('verify');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- me ----------
  async function loadMe() {
    if (!state.token) {
      $('homeAtm').textContent = '—'; $('homeCash').textContent = '—';
      $('homeGoldHeld').textContent = '—'; $('homeStatus').textContent = '—';
      return;
    }
    try {
      const d = await api('/api/me');
      state.me = d;
      state.account = d.account;
      $('homeAtm').textContent = fmt(d.account.atmXp) + ' XP';
      $('homeCash').textContent = fmt(d.account.cashXp) + ' XP';
      $('homeGoldHeld').textContent = fmt(d.account.goldGrams) + ' g';
      $('homeStatus').textContent = d.account.status + (d.account.verified ? ' • Verified' : ' • Not verified');
      $('homeRemaining').textContent = d.remainingPkr !== null ? fmt(d.remainingPkr) + ' PKR' : '—';
      $('wAtm').textContent = fmt(d.account.atmXp) + ' XP';
      $('wCash').textContent = fmt(d.account.cashXp) + ' XP';
      $('wRemaining').textContent = d.remainingPkr !== null ? fmt(d.remainingPkr) + ' PKR' : '—';
      $('tHeld').textContent = fmt(d.account.goldGrams) + ' g';
      $('myRefCode').textContent = d.account.referralCode;
      $('refCount').textContent = d.verifiedReferrals + ' verified';
      $('refMilestone').textContent = d.milestoneProgress;
      $('refList').innerHTML = d.referrals.length
        ? d.referrals.map((x) => '<li><span>' + esc(x.name) + '</span><span class="badge ' + (x.verified ? 'green' : 'gold') + '">' + (x.verified ? 'Verified' : 'Pending') + '</span></li>').join('')
        : '<li class="muted">No referrals yet.</li>';
      $('moveRule').textContent = d.account.feeUnlocked
        ? 'Your ATM → Cash route is unlocked (one-time fee already paid).'
        : (d.account.cashXp >= 30 || d.verifiedReferrals >= 3)
          ? 'Free route available: Cash holds 30 XP or you have 3 verified referrals.'
          : 'Free when Cash holds 30 XP or you have 3 verified referrals — otherwise a one-time 15 XP fee applies.';
      const info = $('accountInfo');
      info.innerHTML =
        '<div class="kv"><span>Name</span><b>' + esc(d.account.name) + '</b></div>' +
        '<div class="kv"><span>Email</span><b>' + esc(d.account.email) + '</b></div>' +
        '<div class="kv"><span>Referral code</span><b>' + esc(d.account.referralCode) + '</b></div>' +
        '<div class="kv"><span>Status</span><b>' + esc(d.account.status) + '</b></div>' +
        '<div class="kv"><span>Verified</span><b>' + (d.account.verified ? 'Yes' : 'No') + '</b></div>' +
        '<div class="kv"><span>ATM → Cash fee</span><b>' + (d.account.feeUnlocked ? 'Unlocked' : 'Not paid yet') + '</b></div>';
      $('verifyInline').style.display = d.account.verified ? 'none' : 'block';
      if (!d.account.verified) $('vEmail').value = d.account.email;
      const led = await api('/api/ledger');
      $('ledgerList').innerHTML = led.ledger.length
        ? led.ledger.map((x) => '<li><span>' + esc(x.note || x.kind) + '</span><b>' + (x.amount >= 0 ? '+' : '') + fmt(x.amount) + ' XP</b></li>').join('')
        : '<li class="muted">No activity yet.</li>';
    } catch (e) {
      if (e && e.error === 'login_required') setLoggedOut();
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function doVerify(email, code) {
    const d = await api('/api/verify', { method: 'POST', body: { email, code } });
    msg(d.already ? 'Already verified.' : 'Account verified. Your referrer earned 10 XP.');
    loadMe();
  }
  $('verifyBtn').addEventListener('click', async () => {
    try { await doVerify($('vEmail').value, $('vCode').value); } catch (e) { msg(errText(e), false); }
  });
  $('resendBtn').addEventListener('click', async () => {
    try { await api('/api/resend-code', { method: 'POST', body: { email: $('vEmail').value, channel: 'sms' } }); msg('A new code was generated. Ask the owner to forward it.'); } catch (e) { msg(errText(e), false); }
  });
  $('verifyPageBtn').addEventListener('click', async () => {
    try { await doVerify($('verifyEmail').value, $('verifyCode').value); } catch (e) { msg(errText(e), false); }
  });
  $('verifyResendBtn').addEventListener('click', async () => {
    try { await api('/api/resend-code', { method: 'POST', body: { email: $('verifyEmail').value, channel: $('verifyChannel').value } }); msg('A new code was generated. Ask the owner to forward it.'); } catch (e) { msg(errText(e), false); }
  });

  // ---------- wallet ----------
  $('moveBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/move-to-cash', { method: 'POST', body: { amount: $('moveAmount').value, pin: $('movePin').value } });
      msg(d.feeCharged ? 'Moved to Cash. One-time 15 XP fee paid — the route is now unlocked.' : 'Moved to Cash.');
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  $('sendBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/send-tokens', { method: 'POST', body: { to: $('sendTo').value, amount: $('sendAmount').value, pin: $('sendPin').value } });
      msg('Sent ' + fmt($('sendAmount').value) + ' XP to ' + d.receiver + ' (ATM).');
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  $('buyBtn').addEventListener('click', async () => {
    try {
      await api('/api/token-purchase', { method: 'POST', body: { amountXp: $('buyAmount').value, amountPkr: $('buyPkr').value, method: $('buyMethod').value, receiptRef: $('buyReceipt').value } });
      msg('Purchase submitted. XP is issued to your ATM after the owner verifies the payment.');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- trading ----------
  async function loadGold() { await loadPrices(); }
  $('buyGoldBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/buy-gold', { method: 'POST', body: { grams: $('buyGrams').value } });
      msg('Bought ' + fmt($('buyGrams').value) + ' g gold for ' + fmt(d.cost) + ' XP.');
      loadMe(); loadGold();
    } catch (e) { msg(errText(e), false); }
  });
  $('sellGoldBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/sell-gold', { method: 'POST', body: { grams: $('sellGrams').value } });
      msg('Sold ' + fmt($('sellGrams').value) + ' g gold for ' + fmt(d.proceeds) + ' XP.');
      loadMe(); loadGold();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- wheel ----------
  const grid = $('wheelGrid');
  for (let i = 0; i <= 9; i++) {
    const b = document.createElement('button');
    b.textContent = i;
    b.addEventListener('click', () => {
      state.wheelPick = i;
      grid.querySelectorAll('button').forEach((x) => x.classList.remove('sel'));
      b.classList.add('sel');
    });
    grid.appendChild(b);
  }
  $('spinBtn').addEventListener('click', async () => {
    if (state.wheelPick === null) { msg('Pick a number first.', false); return; }
    try {
      const d = await api('/api/wheel', { method: 'POST', body: { pick: state.wheelPick, bet: $('wheelBet').value } });
      $('wheelResult').textContent = d.won
        ? 'Pin landed on ' + d.result + ' — 10x! You won ' + fmt(d.payout) + ' XP.'
        : 'Pin landed on ' + d.result + ' — bet lost.';
      $('wheelResult').style.color = d.won ? '#007a46' : '#e63946';
      $('spinList').innerHTML = '<li><span>Pick ' + d.pick + ' → ' + d.result + '</span><b>' + (d.won ? '+' + fmt(d.payout) : '−' + fmt($('wheelBet').value)) + ' XP</b></li>' + $('spinList').innerHTML;
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- withdrawals ----------
  $('wdBtn').addEventListener('click', async () => {
    try {
      await api('/api/withdraw', { method: 'POST', body: { method: $('wdMethod').value, accountNumber: $('wdNumber').value, amount: $('wdAmount').value, pin: $('wdPin').value } });
      msg('Withdrawal requested. Status will appear below.');
      loadWithdrawals(); loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  async function loadWithdrawals() {
    if (!state.token) return;
    try {
      const d = await api('/api/withdrawals');
      $('wdList').innerHTML = d.withdrawals.length
        ? d.withdrawals.map((w) => '<li><span>' + esc(w.method) + ' • ' + fmt(w.amount_xp) + ' XP • ' + esc(w.account_number) + '</span><span class="status ' + w.status + '">' + w.status.toUpperCase() + '</span></li>').join('')
        : '<li class="muted">No requests yet.</li>';
    } catch (e) { /* ignore */ }
  }

  // ---------- owner panel (hidden: 5 taps on the title) ----------
  let taps = 0, tapTimer = null;
  $('brandTitle').addEventListener('click', () => {
    taps += 1;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => { taps = 0; }, 2500);
    if (taps >= 5) {
      taps = 0;
      show('owner');
      if (state.ownerToken) openOwner();
    }
  });

  $('ownerLoginBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/owner/login', { method: 'POST', body: { pin: $('ownerPin').value } });
      state.ownerToken = d.token;
      sessionStorage.setItem('xp_owner_token', d.token);
      $('ownerPin').value = '';
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });
  $('ownerLogoutBtn').addEventListener('click', () => {
    state.ownerToken = null;
    sessionStorage.removeItem('xp_owner_token');
    $('ownerBody').style.display = 'none';
    $('ownerLoginBox').style.display = 'block';
    ['ownerCodesCard', 'ownerPanels', 'ownerPanels2', 'ownerPanels3'].forEach((id) => { $(id).style.display = 'none'; });
    show('home');
  });
  $('ownerRefreshBtn').addEventListener('click', openOwner);

  async function openOwner() {
    $('ownerLoginBox').style.display = 'none';
    $('ownerBody').style.display = 'block';
    ['ownerCodesCard', 'ownerPanels', 'ownerPanels2', 'ownerPanels3'].forEach((id) => { $(id).style.display = 'block'; });
    try {
      const d = await api('/api/owner/overview', { owner: true });
      const c = d.counts;
      $('oAccounts').textContent = c.accounts;
      $('oVerified').textContent = c.verified;
      $('oAtm').textContent = fmt(c.total_atm) + ' XP';
      $('oCash').textContent = fmt(c.total_cash) + ' XP';
      $('oPendWd').textContent = c.pending_withdrawals;
      $('oPendPur').textContent = c.pending_purchases;
      $('ownerCodes').innerHTML = d.pendingCodes.length ? d.pendingCodes.map((x) => {
        const text = encodeURIComponent('Your Expense verification code is ' + x.code + ' (valid 15 minutes).');
        return '<div class="kv"><span>' + esc(x.name) + ' • ' + esc(x.email) + '<br><span class="muted">' + esc(x.channel) + ' • ' + esc(x.phone || '') + '</span></span>' +
          '<span><b>' + esc(x.code) + '</b> <a target="_blank" rel="noopener" href="https://wa.me/?text=' + text + '">WhatsApp</a> · ' +
          '<a href="sms:?body=' + text + '">SMS</a> · <a href="mailto:' + esc(x.email) + '?subject=Expense%20verification%20code&body=' + text + '">Email</a></span></div>';
      }).join('') : '<p class="muted">No pending codes.</p>';
      $('ownerWithdrawals').innerHTML = d.pendingWithdrawals.length ? d.pendingWithdrawals.map((w) => {
        return '<div class="card" style="box-shadow:none;margin-bottom:10px"><div class="kv"><span><b>' + esc(w.name) + '</b> • ' + esc(w.method) + ' • ' + esc(w.account_number) + '</span><b>' + fmt(w.amount_xp) + ' XP (' + fmt(w.amount_pkr) + ' PKR)</b></div>' +
          '<div class="otp-card" data-wd="' + w.id + '" data-otp="' + esc(w.otp_code) + '"><div class="code">' + esc(w.otp_code) + '</div><small>Tap this code once to approve &amp; send — one click</small></div>' +
          '<div class="btn-row"><button class="btn red" data-reject="' + w.id + '">Reject</button>' +
          '<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" data-direct="' + w.id + '" style="width:auto"> Direct ATM ($15 fee)</label></div></div>';
      }).join('') : '<p class="muted">No pending withdrawals.</p>';
      document.querySelectorAll('.otp-card').forEach((el) => {
        el.addEventListener('click', async () => {
          const direct = document.querySelector('[data-direct="' + el.dataset.wd + '"]');
          try {
            const r = await api('/api/owner/approve-withdrawal', { owner: true, method: 'POST', body: { withdrawalId: el.dataset.wd, otp: el.dataset.otp, directAtm: !!(direct && direct.checked) } });
            msg('Sent ' + fmt(r.amountXp) + ' XP via ' + r.method + ' to ' + r.accountNumber + '.');
            openOwner();
          } catch (e) { msg(errText(e), false); }
        });
      });
      document.querySelectorAll('[data-reject]').forEach((el) => {
        el.addEventListener('click', async () => {
          try { await api('/api/owner/reject-withdrawal', { owner: true, method: 'POST', body: { withdrawalId: el.dataset.reject } }); msg('Withdrawal rejected.'); openOwner(); } catch (e) { msg(errText(e), false); }
        });
      });
      $('ownerPurchases').innerHTML = d.pendingPurchases.length ? d.pendingPurchases.map((p) => {
        return '<div class="kv"><span><b>' + esc(p.name) + '</b> • ' + fmt(p.amount_xp) + ' XP • ' + esc(p.method) + ' • ' + esc(p.receipt_ref || '') + '</span>' +
          '<span><button class="btn" data-approve-pur="' + p.id + '">Approve</button> <button class="btn red" data-reject-pur="' + p.id + '">Reject</button></span></div>';
      }).join('') : '<p class="muted">No pending purchases.</p>';
      document.querySelectorAll('[data-approve-pur]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/approve-purchase', { owner: true, method: 'POST', body: { purchaseId: el.dataset.approvePur, approve: true } }); msg('Purchase approved — XP issued.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      document.querySelectorAll('[data-reject-pur]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/approve-purchase', { owner: true, method: 'POST', body: { purchaseId: el.dataset.rejectPur, approve: false } }); msg('Purchase rejected.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      $('ownerAccounts').innerHTML = '<table><tr><th>Name</th><th>Email</th><th>Referral</th><th>ATM</th><th>Cash</th><th>Status</th><th></th></tr>' +
        d.accounts.map((a) => '<tr><td>' + esc(a.name) + '</td><td>' + esc(a.email) + '</td><td>' + esc(a.referral_code) + '</td><td>' + fmt(a.atm_xp) + '</td><td>' + fmt(a.cash_xp) + '</td><td>' + esc(a.status) + (a.verified ? ' ✓' : '') + '</td>' +
          '<td><button class="btn ghost" data-suspend="' + a.id + '">' + (a.status === 'suspended' ? 'Unsuspend' : 'Suspend') + '</button> ' +
          '<button class="btn ghost" data-verify-now="' + esc(a.email) + '">Verify now</button> ' +
          '<button class="btn ghost" data-unblock="' + esc(a.email) + '">Unblock</button></td></tr>').join('') + '</table>';
      document.querySelectorAll('[data-suspend]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/suspend', { owner: true, method: 'POST', body: { accountId: el.dataset.suspend, suspend: el.textContent.trim() === 'Suspend' } }); msg('Updated.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      document.querySelectorAll('[data-verify-now]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/verify-now', { owner: true, method: 'POST', body: { email: el.dataset.verifyNow } }); msg('Account verified.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      document.querySelectorAll('[data-unblock]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/unblock', { owner: true, method: 'POST', body: { email: el.dataset.unblock } }); msg('Account unblocked.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      $('ownerMilestones').innerHTML = d.milestones.length ? d.milestones.map((m) => {
        return '<div class="kv"><span>' + esc(m.name) + ' • ' + esc(m.status) + '</span><span>' +
          (m.status === 'pending' ? '<button class="btn gold" data-milestone="' + m.id + '">Mark paid</button>' : 'Paid ' + fmt(m.investment_back_xp) + ' XP + ' + fmt(m.bonus_xp) + ' XP bonus') + '</span></div>';
      }).join('') : '<p class="muted">No 15-referral milestones yet.</p>';
      document.querySelectorAll('[data-milestone]').forEach((el) => el.addEventListener('click', async () => {
        const bonus = prompt('Extra milestone bonus in XP (0 if none):', '0');
        if (bonus === null) return;
        try { const r = await api('/api/owner/mark-milestone-paid', { owner: true, method: 'POST', body: { milestoneId: el.dataset.milestone, bonusXp: bonus } }); msg('Milestone paid: ' + fmt(r.total) + ' XP. Account life ended.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      $('ownerLedger').innerHTML = d.ledger.length ? '<ul class="list">' + d.ledger.map((x) => '<li><span>' + esc(x.name) + ' • ' + esc(x.note || x.kind) + '</span><b>' + (x.amount >= 0 ? '+' : '') + fmt(x.amount) + ' XP</b></li>').join('') + '</ul>' : '<p class="muted">No ledger entries.</p>';
    } catch (e) {
      if (e && e.error === 'owner_login_required') {
        state.ownerToken = null;
        sessionStorage.removeItem('xp_owner_token');
        $('ownerBody').style.display = 'none';
        $('ownerLoginBox').style.display = 'block';
        msg('Owner session expired — login again.', false);
      } else {
        msg(errText(e), false);
      }
    }
  }

  $('ocBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/owner/create-account', { owner: true, method: 'POST', body: { name: $('ocName').value, email: $('ocEmail').value, phone: $('ocPhone').value, pin: $('ocPin').value, referralCode: $('ocRef').value } });
      msg('Account created. Referral code: ' + d.referralCode);
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });
  $('itBtn').addEventListener('click', async () => {
    try {
      await api('/api/owner/issue-tokens', { owner: true, method: 'POST', body: { email: $('itEmail').value, amount: $('itAmount').value, wallet: $('itWallet').value, note: $('itNote').value } });
      msg('XP issued.');
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- boot ----------
  (async function boot() {
    await loadPrices();
    if (state.token) {
      try {
        const d = await api('/api/me');
        setLoggedIn(d.account);
        loadMe();
      } catch (e) { setLoggedOut(); }
    }
    setInterval(loadPrices, 5 * 60 * 1000);
  })();
})();
