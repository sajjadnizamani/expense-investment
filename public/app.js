// Expense Investment — frontend. The hidden panel is the Owner panel,
// opened only by tapping the title 5 times.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => (n === null || n === undefined || isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));
  // Price displays are USDT only — PKR never appears in a price
  // display (owner rule, 2026-12-06). USDT 4 decimals. A missing
  // value shows "—", never a fabricated number. One format is used for
  // the landing AND the Trade XP chart label, so the price always reads
  // the same everywhere on the site.
  const fmtUsdt4 = (n) => (n === null || n === undefined || isNaN(n) ? '—' : Number(n).toFixed(4));
  // The XP price format (landing hero pill, stats strip, ticker, and the
  // Trade XP chart label): "1.3333 USDT" — USDT only (owner order,
  // 2026-12-06). Compact, so the line fits on ONE line, even on a 360px
  // phone (see the nowrap rules in styles.css). The API still returns
  // the Euro value; the display drops it.
  function formatXpPriceLanding(xp) {
    if (!xp) return '—';
    return fmtUsdt4(xp.xpUsdt) + ' USDT';
  }
  // Convert an internal PKR price to a USDT display string (4 decimals).
  // Used for terminal prices, position rows and chart axes. Returns '—'
  // when the live USD rate is unavailable.
  function pkrToUsdt(v) {
    const rate = state.xp && state.xp.usdPkr;
    if (v === null || v === undefined || isNaN(v) || !rate) return '—';
    return fmtUsdt4(v / rate);
  }
  const state = {
    token: localStorage.getItem('xp_token') || null,
    ownerToken: sessionStorage.getItem('xp_owner_token') || null,
    account: null,
    me: null,
    xp: null,
    p2pRate: null,
    usdtAddr: null,
    usdtLoaded: false,
    wheelPick: null,
    // Hero trading scene: live BTC / Gold market data (Binance klines).
    market: { BTCUSDT: null, PAXGUSDT: null },
    heroAsset: 'BTCUSDT',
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
  // Status badge (verified-badge style: small circle + tick, shown right
  // next to the profile name). Verified = grey outline, no fill; Active =
  // green fill, white tick; Withdraw = blue fill, white tick.
  function statusBadge(tag) {
    if (!tag) return '';
    const label = { verified: 'Verified', active: 'Active', withdraw: 'Withdraw' }[tag] || tag;
    return '<span class="vbadge ' + tag + '" title="' + label + '" aria-label="' + label + '" role="img">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M8 12.5l2.5 2.5L16 9.5"></path></svg></span>';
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
        account_not_found: 'No account with that email.',
        referral_required: 'A referral code is required to register.',
        referral_invalid: 'That referral code is not valid.',
        email_exists: 'An account with this email already exists.',
        account_exists: 'An account with this referral code already exists.',
        root_delete_forbidden: 'The root account can never be deleted.',
        account_id_invalid: 'Pick an account first.',
        code_wrong: 'Wrong code. Try again.',
        code_expired: 'No valid code — send a new code.',
        min_30_xp: 'Minimum is 30 XP.',
        min_10_xp: 'Minimum is 10 XP.',
        min_1_xp: 'Minimum is 1 XP.',
        min_bet_2: 'Minimum bet is 2 XP.',
        min_bet_10: 'Minimum bet is 10 XP.',
        min_01_gram: 'Minimum is 0.1 gram.',
        insufficient_atm: 'Not enough XP in ATM.',
        insufficient_game: 'First transfer tokens to your game balance — minimum 10 XP.',
        insufficient_game_balance: 'Not enough XP in your Game balance.',
        insufficient_cash: 'Not enough XP in your Cash balance.',
        insufficient_xp: 'Not enough XP in total.',
        insufficient_for_fee: 'Not enough XP — the one-time 15 XP fee also applies.',
        recipient_not_found: 'No account with that referral code or email.',
        recipient_not_active: 'The receiver account is not active.',
        cannot_send_self: 'You cannot send XP to yourself.',
        price_unavailable: 'Live price is unavailable right now. Try again in a minute.',
        owner_pin_not_set: 'Owner PIN is not set yet. Set it in the hosting environment first (see DEPLOY.md).',
        owner_pin_invalid: 'Wrong owner PIN.',
        owner_forbidden: 'Only the owner can do this.',
        house_insufficient: 'The house balance cannot cover this right now. Try a smaller amount.',
        same_account: 'From and To must be different accounts.',
        insufficient_balance: 'Not enough XP in that account.',
        account_not_found: 'No account with that email.',
        account_not_active: 'That account is not active.',
        market_invalid: 'Pick XP, BTC or Gold.',
        direction_invalid: 'Pick LONG or SHORT.',
        leverage_invalid: 'Pick a valid leverage (1x, 5x, 10x, 20x or 50x).',
        margin_mode_invalid: 'Pick Isolated or Cross.',
        tp_sl_invalid: 'Take-Profit / Stop-Loss must be on the correct side of the entry price.',
        min_margin_2: 'Minimum margin is 2 XP.',
        min_margin_10: 'Minimum margin is 10 XP.',
        otp_wrong: 'Wrong code.',
        otp_expired: 'That code has expired.',
        already_decided: 'This request was already decided.',
        rate_limited: 'Too many requests — wait a minute.',
        withdraw_locked: 'Withdrawals are locked for 24 hours after a PIN change.',
        payout_account_not_found: 'That saved payout account was not found.',
        payout_account_required: 'Pick a saved wallet address or enter one.',
        wallet_address_invalid: 'Enter a valid Binance BEP20 address (0x… 40 characters).',
        no_pending_withdrawal: 'No withdrawal is waiting for a code.',
        method_invalid: 'Pick a valid payout method.',
        pin_unchanged: 'The new PIN must be different from the current PIN.',
        pin_invalid: 'PIN must be 4–8 digits.',
        phrase_invalid: 'Phrase must be 3–40 characters.',
        game_finished: 'This game is already finished — start a new one.',
        game_not_found: 'Game not found.',
        guess_invalid: 'Enter 4 digits (0–9).',
        game_required: 'Start a game first.',
        percentage_invalid: 'Percentage must be more than 0 and at most 100.',
        basis_invalid: 'Pick a valid basis (balance or investment).',
        pkr_amount_invalid: 'Enter a PKR amount more than 0.',
        usdt_amount_invalid: 'Enter a USDT amount more than 0.',
        rate_invalid: 'Enter a rate more than 0.',
        exchange_invalid: 'Pick Binance or Bitget.',
        txn_hash_invalid: 'Enter a valid transaction hash (0x followed by 64 hex characters).',
        usdt_address_not_set: 'USDT payments are not set up yet — the owner has not saved a deposit address.',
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
    if (view === 'account') { loadMe(); loadTerminalChart(); drawDashTradeChart(); }
    if (view === 'wallet') loadMe();
    if (view === 'trading') loadTerminal();
    else stopPosPoll();
    if (view === 'codebreaker') loadCbGames();
    if (view === 'referral') loadMe();
    if (view === 'withdraw') loadWithdrawals();
    window.scrollTo({ top: 0 });
  }

  document.querySelectorAll('#navTabs button').forEach((b) => {
    b.addEventListener('click', () => show(b.dataset.view));
  });

  // Footer quick links (landing footer band) switch views the same way.
  document.querySelectorAll('.foot-links button').forEach((b) => {
    b.addEventListener('click', () => show(b.dataset.view));
  });

  // ---------- prices (XP only — the asset is XP) ----------
  async function loadPrices() {
    try {
      const xp = await api('/api/token-price');
      state.xp = xp;
      // Landing price displays are USDT only — PKR never appears
      // in a price display (owner rule, 2026-12-06). The internal PKR
      // price stays server-side; the landing only shows the USDT price.
      const pair = formatXpPriceLanding(xp);
      $('xpPriceText').textContent = xp.xpUsdt ? ('1 XP = ' + pair) : 'XP price unavailable';
      $('xpPill').classList.toggle('stale', !!xp.stale);
      $('homeXpPrice').textContent = pair;
      // 24h market stats (from real sampled prices only). When history is
      // shorter than 24h the change is labelled with its first sample.
      const chg = xp.xp24hChangePct;
      const chgTxt = (chg === null || chg === undefined) ? '—' : (chg >= 0 ? '+' : '') + fmt(chg) + '%';
      const chgCls = (chg === null || chg === undefined) ? '' : (chg >= 0 ? 'g' : 'r');
      const home24 = $('homeXp24h');
      home24.textContent = chgTxt;
      home24.className = chgCls;
      updateHeroBadge(); // live 24h change badge next to the hero headline
      // 24h high / low, converted from the internal PKR stats to USDT.
      const hlUsdt = (xp.xp24hHigh !== null && xp.xp24hHigh !== undefined && xp.usdPkr)
        ? fmtUsdt4(xp.xp24hHigh / xp.usdPkr) + ' / ' + fmtUsdt4(xp.xp24hLow / xp.usdPkr) + ' USDT' : '—';
      $('homeXpUsd').textContent = hlUsdt;
      $('tXp24hHL').textContent = hlUsdt;
      const t24 = $('tXp24h');
      t24.textContent = chgTxt;
      t24.className = chgCls;
      $('tXp24hSince').textContent = !xp.xp24hSince
        ? 'No XP price history yet.'
        : xp.xp24hFull ? 'Last 24 hours.' : 'Change since ' + new Date(xp.xp24hSince).toLocaleString() + '.';
      $('priceNote').textContent = xp.stale ? 'Showing the last saved price (live source unreachable).' : '';
      updateTradePrices();
      renderMarketTable(); // live markets table (XP row)
    } catch (e) { /* keep placeholders */ }
    // Live Binance P2P USDT/PKR rate (cached 5 minutes server-side).
    // Shown as the USDT value of a Buy XP payment (informational only).
    try {
      const p2p = await api('/api/p2p-rate');
      state.p2pRate = p2p.rate || null;
    } catch (e) { state.p2pRate = null; }
    updateBuyUsdtEq();
    updateBuyUsdtBox();
    renderTicker();
  }

  // USDT value of the PKR amount typed in the Buy XP form, at the live
  // P2P rate. Informational only — the purchase flow is unchanged.
  function updateBuyUsdtEq() {
    const el = $('buyUsdtEq');
    if (!el) return;
    if (!state.p2pRate) { el.textContent = ''; return; }
    const pkr = parseFloat($('buyPkr').value);
    if (!pkr || pkr <= 0) { el.textContent = '≈ $— USDT at the live P2P rate (Rs ' + fmt(state.p2pRate) + ' / USDT)'; return; }
    el.textContent = '≈ $' + fmt(pkr / state.p2pRate) + ' USDT at the live P2P rate (Rs ' + fmt(state.p2pRate) + ' / USDT)';
  }

  // USDT (BEP20) payment box: the owner's single saved Bitget deposit
  // address. Amount to send = XP x live XP price (internal PKR value)
  // / live P2P rate. The address is fetched once from the public
  // /api/usdt-address endpoint (a receiving address is meant to be
  // shared) and cached.
  const TXN_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
  // A Binance BEP20 deposit address: 0x + 40 hex characters. The
  // withdrawal destination must be one of these — a TRC20 address cannot
  // receive USDT on BEP20.
  const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
  async function loadUsdtAddress() {
    if (state.usdtLoaded) return state.usdtAddr;
    try {
      state.usdtAddr = await api('/api/usdt-address');
    } catch (e) { state.usdtAddr = null; }
    state.usdtLoaded = true;
    return state.usdtAddr;
  }
  async function updateBuyUsdtBox() {
    const box = $('buyUsdtBox');
    if (!box) return;
    // The PKR -> USDT (self-convert) method shares the USDT box (same
    // address, same amount, same warning) and adds its own step guide.
    const m = $('buyMethod').value;
    const isUsdt = m === 'usdt' || m === 'pkr-usdt';
    box.hidden = !isUsdt;
    $('buyPkrUsdtBox').hidden = m !== 'pkr-usdt';
    $('buyPkrLabel').hidden = isUsdt;
    $('buyPkr').hidden = isUsdt;
    $('buyUsdtEq').hidden = isUsdt;
    $('buyReceiptLabel').textContent = isUsdt ? 'Transaction hash (BscScan)' : 'Receipt / transaction reference';
    $('buyReceipt').placeholder = isUsdt ? '0x... (64 hex characters)' : 'Trx ID or receipt no.';
    if (!isUsdt) return;
    const d = await loadUsdtAddress();
    if (!d || !d.address) {
      $('buyUsdtAddr').textContent = 'USDT payments are not set up yet.';
      $('buyUsdtAmt').textContent = '—';
      $('buyUsdtCopy').disabled = true;
      return;
    }
    $('buyUsdtAddr').textContent = d.address;
    $('buyUsdtNet').textContent = d.network || 'BEP20 (BNB Smart Chain)';
    $('buyUsdtCopy').disabled = false;
    const xp = parseFloat($('buyAmount').value);
    if (!xp || xp < 10) { $('buyUsdtAmt').textContent = 'Enter an XP amount (min 10).'; return; }
    if (!state.xp || !state.xp.xpPkr || !state.p2pRate) { $('buyUsdtAmt').textContent = 'Price unavailable right now — try again in a minute.'; return; }
    $('buyUsdtAmt').textContent = '$' + fmt((xp * state.xp.xpPkr) / state.p2pRate) + ' USDT (Rs ' + fmt(state.p2pRate) + ' / USDT)';
  }

  // ---------- live ticker (demo-style scrolling bar) ----------
  function renderTicker() {
    const track = $('tickerTrack');
    if (!track) return;
    // Price is always the live number only — the pricing formula never
    // appears anywhere on the site (owner rule, 2026-12-06).
    let items = '<span>XP PRICE <b>LIVE</b></span><span>REFERRAL BONUS <b>10 XP PER VERIFIED REFERRAL</b></span><span>LUCKY WHEEL PAYS <b class="g">10×</b></span><span>15 REFERRALS = <b>BONUS + INVESTMENT BACK</b></span>';
    if (state.xp && state.xp.xpUsdt) {
      items = '<span>1 XP = <b>' + formatXpPriceLanding(state.xp) + '</b></span>' + items;
    }
    track.innerHTML = items + items;
  }

  // ---------- canvas helpers: crisp HD rendering + chart scaling ----------
  // fitCanvas sizes the backing store by devicePixelRatio so candles,
  // wicks and volume bars stay sharp on phones and desktops, and returns
  // the context (pre-scaled) plus the CSS-pixel width/height to draw in.
  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || parseInt(cv.getAttribute('width'), 10) || 600;
    const h = cv.clientHeight || parseInt(cv.getAttribute('height'), 10) || 200;
    const bw = Math.max(1, Math.round(w * dpr));
    const bh = Math.max(1, Math.round(h * dpr));
    if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, W: w, H: h };
  }
  // Price range for a candle list (plus the current price). Returns
  // { lo, hi } only — the caller supplies the canvas size.
  function chartScale(candles, current) {
    let lo = Infinity, hi = -Infinity;
    candles.forEach((c) => { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });
    if (current) { lo = Math.min(lo, current); hi = Math.max(hi, current); }
    if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
    const pad = (hi - lo) * 0.12 || 1;
    return { lo: lo - pad, hi: hi + pad };
  }
  // Axis label for an internal PKR price, shown in USDT (4 decimals).
  // Falls back to the bare number when the live USD rate is unavailable.
  function axisUsdt(v) {
    const rate = state.xp && state.xp.usdPkr;
    return rate ? fmtUsdt4(v / rate) : fmt(v);
  }
  // ---------- XP candlestick chart (terminal) ----------
  // Candles are stored in PKR internally; the axis and the current-price
  // label are converted to USDT at display time (owner rule, 2026-12-06).
  // axisFmt formats the price-axis labels (default: XP prices converted
  // PKR -> USDT); emptyText is shown when fewer than 2 candles exist.
  function drawXpChart(candles, current, cv, axisFmt, emptyText) {
    cv = cv || $('xpChart');
    if (!cv) return;
    axisFmt = axisFmt || axisUsdt;
    emptyText = emptyText || 'Collecting live XP prices — candles appear as history grows.';
    const { ctx, W, H } = fitCanvas(cv);
    const { lo, hi } = chartScale(candles || [], current);
    ctx.clearRect(0, 0, W, H);
    // Volume bars (real volume from Binance klines; XP candles carry no
    // volume, so the strip only appears for BTC/Gold). The price area
    // shrinks to make room for the strip at the bottom.
    const hasVol = !!(candles && candles.some((c) => (c.v || 0) > 0));
    const volH = hasVol ? Math.max(18, Math.round((H - 26) * 0.22)) : 0;
    const plotW = W - 58, plotH = H - 26 - volH;
    const y = (v) => 6 + (1 - (v - lo) / (hi - lo)) * (plotH - 12);
    // Price gridlines + labels.
    ctx.font = '11px sans-serif';
    for (let i = 0; i <= 4; i++) {
      const v = lo + ((hi - lo) * i) / 4;
      const yy = y(v);
      ctx.strokeStyle = '#e3e8ef';
      ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke();
      ctx.fillStyle = '#5a6b7c';
      ctx.fillText(axisFmt(v), plotW + 6, yy + 4);
    }
    if (!candles || candles.length < 2) {
      ctx.fillStyle = '#5a6b7c';
      ctx.font = '13px sans-serif';
      ctx.fillText(emptyText, 12, H / 2);
      if (current) {
        ctx.strokeStyle = '#0b5fff';
        ctx.setLineDash([5, 4]);
        ctx.beginPath(); ctx.moveTo(0, y(current)); ctx.lineTo(plotW, y(current)); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#0b5fff';
        ctx.fillText(axisFmt(current), plotW + 6, y(current) + 4);
      }
      return;
    }
    const bw = plotW / candles.length;
    if (state.chartMode === 'line') {
      ctx.strokeStyle = '#0b5fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      candles.forEach((c, i) => {
        const x = i * bw + bw / 2;
        if (i === 0) ctx.moveTo(x, y(c.c)); else ctx.lineTo(x, y(c.c));
      });
      ctx.stroke();
      ctx.lineWidth = 1;
    } else {
      candles.forEach((c, i) => {
        const x = i * bw + bw / 2;
        const up = c.c >= c.o;
        ctx.strokeStyle = up ? '#00a862' : '#e63946';
        ctx.fillStyle = up ? '#00a862' : '#e63946';
        ctx.beginPath(); ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l)); ctx.stroke();
        const top = y(Math.max(c.o, c.c)), hgt = Math.max(2, Math.abs(y(c.o) - y(c.c)));
        ctx.fillRect(x - Math.max(2, bw * 0.28), top, Math.max(4, bw * 0.56), hgt);
      });
    }
    // Moving-average overlay (5 candles) + time axis.
    if (state.showMA && candles.length >= 5) {
      ctx.strokeStyle = '#f2a900';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 4; i < candles.length; i++) {
        let s = 0;
        for (let j = i - 4; j <= i; j++) s += candles[j].c;
        const x = i * bw + bw / 2, yy = y(s / 5);
        if (i === 4) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
      }
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    // Volume bars, drawn in the strip below the price area (green for
    // up candles, red for down candles).
    if (hasVol) {
      const maxV = Math.max.apply(null, candles.map((c) => c.v || 0));
      const stripTop = 6 + plotH + 4;
      ctx.globalAlpha = 0.55;
      candles.forEach((c, i) => {
        const x = i * bw + bw / 2;
        const vh = maxV > 0 ? ((c.v || 0) / maxV) * (volH - 4) : 0;
        ctx.fillStyle = c.c >= c.o ? '#00a862' : '#e63946';
        ctx.fillRect(x - Math.max(2, bw * 0.28), stripTop + (volH - 4) - vh, Math.max(4, bw * 0.56), Math.max(1, vh));
      });
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = '#5a6b7c';
    ctx.font = '11px sans-serif';
    const first = new Date(candles[0].t), last = new Date(candles[candles.length - 1].t);
    const tf = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    ctx.fillText(tf(first), 4, H - 6);
    const mid = new Date(candles[Math.floor(candles.length / 2)].t);
    ctx.fillText(tf(mid), plotW / 2 - 14, H - 6);
    ctx.fillText(tf(last), plotW - 40, H - 6);
    // Current-price line.
    if (current) {
      ctx.strokeStyle = '#0b5fff';
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(0, y(current)); ctx.lineTo(plotW, y(current)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#0b5fff';
      ctx.fillText(axisFmt(current), plotW + 6, y(current) + 4);
    }
  }

  // ---------- hero chart (landing): live XP candles + LIVE 24h change arrow ----------
  // Only real sampled candles are drawn; with no history yet it shows the
  // live price line. The arrow is NOT a decoration: it points UP when the
  // real 24h XP change (GET /api/token-price) is positive and DOWN when it
  // is negative, coloured green/red to match. Lower bars show how many
  // live prices were sampled in each bucket — real sample counts, never
  // fabricated volume. Never fabricated candles.
  let heroTick = 0;
  const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  // The live 24h change, from GET /api/token-price only.
  function heroChange() {
    const chg = state.xp && state.xp.xp24hChangePct;
    if (chg === null || chg === undefined) return { dir: 'flat', pct: null, text: '24h change: —', cls: '' };
    if (chg === 0) return { dir: 'flat', pct: 0, text: '24h change: 0%', cls: '' }; // flat market: a dash, never an up arrow
    const up = chg > 0;
    return { dir: up ? 'up' : 'down', pct: chg, text: '24h change: ' + (up ? '▲ +' : '▼ ') + fmt(chg) + '%', cls: up ? 'g' : 'r' };
  }
  function updateHeroBadge() {
    const b = $('heroChangeBadge');
    if (!b) return;
    const c = heroChange();
    b.textContent = c.text;
    b.className = 'change-badge' + (c.cls ? ' ' + c.cls : '');
  }
  // ---------- hero trading scene (landing): LIVE BTC + Gold candles ----------
  // Real Binance klines only (15m, last 100) — never fabricated. BTC and
  // Gold (PAXGUSDT) are toggleable; both are fetched and refreshed every
  // ~30s. If a fetch fails the last good candles keep showing (graceful,
  // never blank, never a crash). If PAXG klines are unavailable the
  // server falls back to a live gold line from sampled gold-api.com
  // prices. Lower bars are REAL Binance trading volume.
  // The arrow top-right is the LIVE XP 24h change (GET /api/token-price)
  // — it is NOT the BTC/Gold move; its label says "XP" so it cannot be
  // mistaken for one. Rendered with devicePixelRatio scaling (HD).
  // 24h change of the shown asset, from its own real candles: first
  // close inside the last 24h vs the last close. Null when not computable.
  function heroAssetChange(candles) {
    if (!candles || candles.length < 2) return null;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const win = candles.filter((c) => c.t >= cutoff);
    if (win.length < 2) return null;
    const first = win[0].c, last = win[win.length - 1].c;
    if (!first || first <= 0) return null;
    return ((last - first) / first) * 100;
  }
  // Compact axis price: no thousands separator, whole numbers for large
  // prices (BTC ~44,623) so labels fit the left margin.
  function fmtAxis(v) {
    if (v === null || v === undefined || isNaN(v)) return '—';
    return v >= 1000 ? String(Math.round(v)) : Number(v).toFixed(2);
  }
  function drawHeroChart() {
    const cv = $('heroChart');
    if (!cv) return;
    const { ctx, W, H } = fitCanvas(cv);
    ctx.clearRect(0, 0, W, H);
    const data = state.market[state.heroAsset];
    const isGold = state.heroAsset === 'PAXGUSDT';
    const sym = isGold ? 'GOLD' : 'BTC';
    const pair = isGold ? 'PAXG/USDT' : 'BTC/USDT';
    const plotX0 = 48, plotW = W - plotX0, plotTop = 34, plotBottom = 140, volTop = 148, volBottom = 178;
    const tf = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const roomy = W >= 480; // narrow phones: shorter labels, no overlap
    if (data && data.mode === 'candles' && data.candles && data.candles.length >= 2) {
      const list = data.candles.slice(-48);
      const price = list[list.length - 1].c;
      const { lo, hi } = chartScale(list, price);
      const y = (v) => plotTop + (1 - (v - lo) / (hi - lo)) * (plotBottom - plotTop);
      // Gridlines + price labels (left margin).
      ctx.font = '10px sans-serif';
      for (let i = 0; i <= 3; i++) {
        const v = lo + ((hi - lo) * i) / 3;
        const yy = y(v);
        ctx.strokeStyle = 'rgba(255,255,255,.10)';
        ctx.beginPath(); ctx.moveTo(plotX0, yy); ctx.lineTo(W, yy); ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,.6)';
        ctx.textAlign = 'right';
        ctx.fillText(fmtAxis(v), plotX0 - 6, yy + 3);
        ctx.textAlign = 'left';
      }
      const bw = plotW / list.length;
      // Real Binance volume bars (base-asset volume from the klines).
      let maxV = 1;
      list.forEach((c) => { maxV = Math.max(maxV, c.v || 0); });
      list.forEach((c, i) => {
        const x = plotX0 + i * bw + bw / 2;
        const up = c.c >= c.o;
        ctx.strokeStyle = up ? '#00c853' : '#ff5252';
        ctx.fillStyle = up ? '#00c853' : '#ff5252';
        ctx.beginPath(); ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l)); ctx.stroke();
        const top = y(Math.max(c.o, c.c)), hgt = Math.max(2, Math.abs(y(c.o) - y(c.c)));
        ctx.fillRect(x - Math.max(2, bw * 0.26), top, Math.max(4, bw * 0.52), hgt);
        const bh = Math.max(3, ((c.v || 0) / maxV) * (volBottom - volTop));
        ctx.globalAlpha = 0.55;
        ctx.fillRect(x - Math.max(2, bw * 0.26), volBottom - bh, Math.max(4, bw * 0.52), bh);
        ctx.globalAlpha = 1;
      });
      // Live price line.
      ctx.strokeStyle = '#4da3ff';
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(plotX0, y(price)); ctx.lineTo(W, y(price)); ctx.stroke();
      ctx.setLineDash([]);
      // Asset label (top-left): symbol + live price + its own 24h change.
      const chg = heroAssetChange(list);
      const chgTxt = (roomy && chg !== null) ? '  ' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '% (24h)' : '';
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 13px sans-serif';
      ctx.fillText(pair + '  ' + fmt(price) + chgTxt, plotX0 + 2, 16);
      // Time axis.
      ctx.fillStyle = 'rgba(255,255,255,.6)';
      ctx.font = '11px sans-serif';
      ctx.fillText(tf(new Date(list[0].t)), plotX0 + 2, H - 6);
      ctx.fillText(tf(new Date(list[list.length - 1].t)), W - 44, H - 6);
    } else if (data && data.mode === 'line' && data.prices && data.prices.length >= 2) {
      // Gold line fallback: live line + area from sampled gold prices.
      const pts = data.prices.slice(-48);
      const price = data.price || pts[pts.length - 1].p;
      const vals = pts.map((p) => p.p);
      let lo = Math.min.apply(null, vals.concat([price]));
      let hi = Math.max.apply(null, vals.concat([price]));
      const pad = (hi - lo) * 0.12 || 1; lo -= pad; hi += pad;
      const y = (v) => plotTop + (1 - (v - lo) / (hi - lo)) * (plotBottom - plotTop);
      const x = (i) => plotX0 + (i / (pts.length - 1)) * plotW;
      ctx.font = '10px sans-serif';
      for (let i = 0; i <= 3; i++) {
        const v = lo + ((hi - lo) * i) / 3;
        const yy = y(v);
        ctx.strokeStyle = 'rgba(255,255,255,.10)';
        ctx.beginPath(); ctx.moveTo(plotX0, yy); ctx.lineTo(W, yy); ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,.6)';
        ctx.textAlign = 'right';
        ctx.fillText(fmtAxis(v), plotX0 - 6, yy + 3);
        ctx.textAlign = 'left';
      }
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(x(i), y(p.p)); else ctx.lineTo(x(i), y(p.p)); });
      ctx.strokeStyle = '#f2a900';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.lineTo(x(pts.length - 1), plotBottom);
      ctx.lineTo(x(0), plotBottom);
      ctx.closePath();
      ctx.fillStyle = 'rgba(242,169,0,.12)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 13px sans-serif';
      ctx.fillText('GOLD (XAU/USD)  $' + fmt(price) + '  — live line', plotX0 + 2, 16);
      ctx.fillStyle = 'rgba(255,255,255,.6)';
      ctx.font = '11px sans-serif';
      ctx.fillText(tf(new Date(pts[0].t)), plotX0 + 2, H - 6);
      ctx.fillText(tf(new Date(pts[pts.length - 1].t)), W - 44, H - 6);
    } else {
      // No market data yet (first load or source unreachable): keep the
      // scene honest — a loading line, never fabricated candles.
      ctx.fillStyle = 'rgba(255,255,255,.75)';
      ctx.font = '13px sans-serif';
      ctx.fillText('Loading live ' + sym + ' prices…', plotX0 + 2, H / 2);
    }
    // LIVE XP 24h change arrow (top-right, above the plot): direction and
    // colour come from the real 24h XP change (GET /api/token-price) —
    // never a fixed decoration. Labelled "XP" so it is not read as the
    // BTC/Gold move.
    const c = heroChange();
    const bob = reducedMotion() ? 0 : Math.sin(heroTick * 0.6) * 3;
    const ax = W - 46, ay = 20 + bob;
    ctx.lineCap = 'round';
    if (c.dir === 'flat') {
      ctx.strokeStyle = '#8fa3b8';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.moveTo(ax - 22, ay); ctx.lineTo(ax + 22, ay); ctx.stroke();
    } else {
      const up = c.dir === 'up';
      const col = up ? '#00c853' : '#ff5252';
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 5;
      ctx.beginPath();
      if (up) { ctx.moveTo(ax - 22, ay + 14); ctx.lineTo(ax + 14, ay - 12); }
      else { ctx.moveTo(ax - 22, ay - 14); ctx.lineTo(ax + 14, ay + 12); }
      ctx.stroke();
      // Arrow head at the tip.
      ctx.beginPath();
      if (up) { ctx.moveTo(ax + 14, ay - 12); ctx.lineTo(ax + 6, ay + 1); ctx.lineTo(ax - 1, ay - 9); }
      else { ctx.moveTo(ax + 14, ay + 12); ctx.lineTo(ax + 6, ay - 1); ctx.lineTo(ax - 1, ay + 9); }
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = col;
      ctx.font = 'bold 13px sans-serif';
      ctx.textAlign = 'right';
      if (W >= 420) ctx.fillText('XP ' + (up ? '+' : '') + fmt(c.pct) + '%', ax - 30, ay + 5);
      ctx.textAlign = 'left';
    }
    ctx.lineWidth = 1;
  }
  // Load live BTC + Gold candles for the hero scene (both symbols, in
  // parallel). A failed fetch keeps the last good data — never blank,
  // never a crash. Called on boot and every 30 seconds.
  async function loadMarketCandles() {
    for (const sym of ['BTCUSDT', 'PAXGUSDT']) {
      try {
        const d = await api('/api/market-candles?symbol=' + sym);
        if (!d || d.ok === false) continue;
        const hasData = d.mode === 'candles' ? (d.candles && d.candles.length) : (d.prices && d.prices.length) || d.price;
        if (hasData || !state.market[sym]) state.market[sym] = d;
      } catch (e) { /* keep last good data */ }
    }
    // Keep the trade chart's BTC/Gold candle cache fresh from this same
    // fetch, so the account dashboard chart and the terminal 24h
    // high/low/change stay live every 30 seconds (this refresh is the
    // only poll that runs while the account view is open).
    const btcD = state.market.BTCUSDT;
    if (btcD && btcD.mode === 'candles' && btcD.candles && btcD.candles.length) state.btcCandles = btcD.candles;
    const gldD = state.market.PAXGUSDT;
    if (gldD && gldD.mode === 'candles' && gldD.candles && gldD.candles.length) { state.goldCandles = gldD.candles; state.goldMode = 'candles'; }
    else if (gldD && gldD.mode === 'line' && gldD.prices && gldD.prices.length) { state.goldCandles = gldD.prices.map((p) => ({ t: p.t, o: p.p, h: p.p, l: p.p, c: p.p, v: 0 })); state.goldMode = 'line'; }
    updateTradePrices();
    drawHeroChart();
    updateMarketNote();
    renderMarketTable(); // live markets table (BTC/Gold rows)
    // Keep the account dashboard trade chart live while it is visible.
    if ($('view-account').classList.contains('active')) drawDashTradeChart();
  }
  // One-line note under the hero scene: stale data or the gold line
  // fallback, so the visitor always knows what they are looking at.
  function updateMarketNote() {
    const el = $('marketNote');
    if (!el) return;
    const d = state.market[state.heroAsset];
    if (!d) { el.textContent = ''; return; }
    if (d.mode === 'line') {
      el.textContent = 'Gold chart is a live line from sampled gold prices (PAXG candles unavailable).';
    } else if (d.stale) {
      el.textContent = 'Showing the last saved candles (live source unreachable).';
    } else {
      el.textContent = '';
    }
  }
  // BTC / Gold toggle above the hero scene.
  function setHeroAsset(sym) {
    state.heroAsset = sym;
    const btc = $('heroBtcBtn'), gold = $('heroGoldBtn');
    if (btc) btc.classList.toggle('active', sym === 'BTCUSDT');
    if (gold) gold.classList.toggle('active', sym === 'PAXGUSDT');
    drawHeroChart();
    updateMarketNote();
  }

  // ---------- live markets table (landing, exchange-style) ----------
  // Rows for XP, BTC and Gold, fed ONLY by data already fetched: XP
  // from GET /api/token-price, BTC/Gold from GET /api/market-candles.
  // Nothing is fabricated: a row shows "—" until its real data arrives.
  function drawSpark(cv, values, up) {
    if (!cv || !values || values.length < 2) return;
    const { ctx, W, H } = fitCanvas(cv);
    ctx.clearRect(0, 0, W, H);
    let lo = Infinity, hi = -Infinity;
    values.forEach((v) => { lo = Math.min(lo, v); hi = Math.max(hi, v); });
    if (!isFinite(lo) || !isFinite(hi) || hi === lo) { lo -= 1; hi += 1; }
    const x = (i) => (i / (values.length - 1)) * (W - 2) + 1;
    const y = (v) => 2 + (1 - (v - lo) / (hi - lo)) * (H - 4);
    const col = up === false ? '#e63946' : '#00a862';
    ctx.beginPath();
    values.forEach((v, i) => { if (i === 0) ctx.moveTo(x(i), y(v)); else ctx.lineTo(x(i), y(v)); });
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.lineTo(x(values.length - 1), H);
    ctx.lineTo(x(0), H);
    ctx.closePath();
    ctx.fillStyle = up === false ? 'rgba(230,57,70,.10)' : 'rgba(0,168,98,.10)';
    ctx.fill();
    ctx.lineWidth = 1;
  }
  function chgHtml(chg) {
    if (chg === null || chg === undefined) return '<span class="chg flat">—</span>';
    const up = chg >= 0;
    return '<span class="chg ' + (up ? 'up' : 'down') + '">' + (up ? '▲ +' : '▼ ') + fmt(chg) + '%</span>';
  }
  function renderMarketTable() {
    // XP row — live price + 24h change from /api/token-price.
    const xp = state.xp;
    const xpPrice = $('mktXpPrice'), xpChg = $('mktXpChg');
    if (xpPrice) xpPrice.textContent = xp ? formatXpPriceLanding(xp) : '—';
    if (xpChg) xpChg.innerHTML = xp ? chgHtml(xp.xp24hChangePct) : '<span class="chg flat">—</span>';
    drawSpark($('mktXpSpark'), (state.heroCandles || []).map((c) => c.c), xp ? (xp.xp24hChangePct || 0) >= 0 : true);
    // BTC + Gold rows — live Binance klines from /api/market-candles.
    [['BTCUSDT', 'mktBtc'], ['PAXGUSDT', 'mktGold']].forEach(([sym, pre]) => {
      const d = state.market[sym];
      const priceEl = $(pre + 'Price'), chgEl = $(pre + 'Chg');
      if (!priceEl || !chgEl) return;
      if (d && d.mode === 'candles' && d.candles && d.candles.length >= 2) {
        const list = d.candles.slice(-48);
        const last = list[list.length - 1].c;
        const chg = heroAssetChange(list);
        priceEl.textContent = '$' + fmt(last);
        chgEl.innerHTML = chgHtml(chg);
        drawSpark($(pre + 'Spark'), list.map((c) => c.c), (chg || 0) >= 0);
      } else if (d && d.mode === 'line' && d.prices && d.prices.length >= 2) {
        const price = d.price || d.prices[d.prices.length - 1].p;
        priceEl.textContent = '$' + fmt(price);
        chgEl.innerHTML = '<span class="chg flat">—</span>';
        drawSpark($(pre + 'Spark'), d.prices.slice(-48).map((p) => p.p), true);
      }
    });
  }

  // ---------- landing game previews ----------
  // Trade XP preview: the SAME terminal chart renderer, fed with the same
  // real sampled candles — a live preview, not a playable game. Login is
  // still required to open a position.
  function drawTradePreview() {
    const cv = $('tradePreviewChart');
    if (!cv) return;
    drawXpChart(state.heroCandles || [], state.xp && state.xp.xpPkr, cv);
    const note = $('tradePreviewNote');
    if (note) {
      note.textContent = (state.heroCandles && state.heroCandles.length >= 2)
        ? 'Live XP candles from prices sampled by this server.'
        : 'Collecting live XP prices — candles appear as history grows.';
    }
  }
  // Code Breaker demo preview: a FIXED scripted round (secret 4729) that
  // cycles forever. It is labelled a demo on the page: no stake, no XP,
  // no server call — never a real game or a real win.
  const CB_PREVIEW_ROWS = [
    { guess: '1234', exact: 0, partial: 2 },
    { guess: '4781', exact: 2, partial: 0 },
    { guess: '4729', exact: 4, partial: 0, solved: true },
  ];
  let cbPreviewStep = 0, cbPreviewTimer = null;
  function renderCbPreview() {
    // One shared renderer for both demo lists (front page + account
    // dashboard) — same scripted round, same step, no second copy.
    const rows = CB_PREVIEW_ROWS.slice(0, cbPreviewStep + 1);
    const html = rows.map((r) => '<li><span class="cb-digits">' + r.guess.split('').join(' ') + '</span><b>' +
      (r.solved ? 'SOLVED — demo win 5x' : r.exact + ' exact • ' + r.partial + ' partial') + '</b></li>').join('') +
      '<li class="muted"><span>Demo secret 4729 — scripted preview, no XP involved.</span></li>';
    [$('cbPreview'), $('dashCbPreview')].forEach((el) => { if (el) el.innerHTML = html; });
  }
  function startCbPreview() {
    if (cbPreviewTimer || !$('cbPreview')) return;
    if (reducedMotion()) { cbPreviewStep = CB_PREVIEW_ROWS.length - 1; renderCbPreview(); return; }
    cbPreviewStep = 0;
    renderCbPreview();
    cbPreviewTimer = setInterval(() => {
      cbPreviewStep = (cbPreviewStep + 1) % CB_PREVIEW_ROWS.length;
      renderCbPreview();
    }, 2400);
  }
  // Shared wheel helpers: one disc builder + one angle computer for every
  // wheel on the page (demo previews + the real game wheel). The demo
  // previews spin a fixed scripted cycle; the real game wheel spins only
  // on a real spin and lands on the SERVER's result number — never a demo
  // number, never a pre-chosen number.
  function buildWheelDisc(disc) {
    // Build the 10 number cells once per disc, placed around the disc.
    if (!disc || disc.children.length) return;
    for (let i = 0; i <= 9; i++) {
      const s = document.createElement('span');
      s.className = 'wp-num';
      s.dataset.n = i;
      s.textContent = i;
      s.style.transform = 'rotate(' + (i * 36) + 'deg) translateY(-78px) rotate(' + (-i * 36) + 'deg)';
      disc.appendChild(s);
    }
  }
  // Next angle that lands number n at the top, always spinning forward
  // at least one full turn (+ extraTurns full turns for a real spin feel).
  function wheelNextAngle(n, currentAngle, extraTurns) {
    const target = -n * 36;
    let delta = ((target - currentAngle) % 360 + 360) % 360;
    if (delta === 0) delta = 360; // always visibly spin
    return currentAngle + delta + (extraTurns || 0) * 360;
  }
  // Mark the landed number on a disc (green) and clear the rest.
  function markWheelLanded(disc, n) {
    disc.querySelectorAll('.wp-num').forEach((el) => el.classList.toggle('landed', Number(el.dataset.n) === n));
  }
  // Lucky Wheel demo preview: a FIXED scripted spin cycle (numbers
  // 7,3,9,1,5,0,8,4,2,6) that rotates the wheel so the pin lands on the
  // next number every few seconds. It is labelled a demo on the page:
  // no stake, no XP, no server call — never a real game or a real win.
  const WHEEL_PREVIEW_SEQ = [7, 3, 9, 1, 5, 0, 8, 4, 2, 6];
  let wheelPreviewIdx = 0, wheelPreviewAngle = 0, wheelPreviewTimer = null;
  function renderWheelPreview() {
    // One shared renderer for every demo wheel on the page (front page +
    // account dashboard) — same sequence, same angle, no second copy.
    // The real game wheel (.wheel-game) is NOT matched here: it moves
    // only on a real spin, to the server's result.
    const discs = document.querySelectorAll('.wheel-preview .wheel-disc');
    if (!discs.length) return;
    const n = WHEEL_PREVIEW_SEQ[wheelPreviewIdx];
    wheelPreviewAngle = wheelNextAngle(n, wheelPreviewAngle, 0);
    discs.forEach((disc) => {
      disc.style.transform = 'rotate(' + wheelPreviewAngle + 'deg)';
      markWheelLanded(disc, n);
    });
    [$('wheelPreviewResult'), $('dashWheelResult')].forEach((res) => {
      if (res) res.textContent = 'Pin landed on ' + n + ' — demo only, no XP involved.';
    });
  }
  function startWheelPreview() {
    const discs = document.querySelectorAll('.wheel-preview .wheel-disc');
    if (!discs.length || wheelPreviewTimer) return;
    discs.forEach((disc) => buildWheelDisc(disc));
    if (reducedMotion()) { wheelPreviewIdx = 0; renderWheelPreview(); return; }
    wheelPreviewIdx = 0;
    renderWheelPreview();
    wheelPreviewTimer = setInterval(() => {
      wheelPreviewIdx = (wheelPreviewIdx + 1) % WHEEL_PREVIEW_SEQ.length;
      renderWheelPreview();
    }, 3000);
  }
  function startHeroAnim() {
    drawHeroChart();
    drawTradePreview();
    startCbPreview();
    startWheelPreview();
    loadMarketCandles(); // live BTC + Gold scene (both symbols)
    const btc = $('heroBtcBtn'), gold = $('heroGoldBtn');
    if (btc) btc.addEventListener('click', () => setHeroAsset('BTCUSDT'));
    if (gold) gold.addEventListener('click', () => setHeroAsset('PAXGUSDT'));
    setInterval(loadMarketCandles, 30000); // refresh the scene
    if (reducedMotion()) return; // one static frame; no animation
    setInterval(() => {
      heroTick += 1;
      drawHeroChart();
      drawTradePreview();
    }, 1200);
  }
  // Landing CTAs: Start earning scrolls to the registration form; the
  // preview buttons open the real views (games still need login).
  $('startEarningBtn').addEventListener('click', () => {
    if (!state.account) {
      $('loginBox').style.display = 'none';
      $('registerBox').style.display = 'block';
      $('accountChip').style.display = 'none';
      $('authTitle').textContent = 'Register';
    }
    $('authCard').scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
  });
  $('openTradeBtn').addEventListener('click', () => show('trading'));
  $('openCbBtn').addEventListener('click', () => show('codebreaker'));
  $('openWheelBtn').addEventListener('click', () => show('wheel'));

  // ---------- auth ----------
  function setLoggedIn(account) {
    state.account = account;
    $('loginBox').style.display = 'none';
    $('registerBox').style.display = 'none';
    $('accountChip').style.display = 'block';
    $('navLogoutBtn').style.display = 'inline-block';
    $('navName').textContent = account.name;
    $('navName').style.display = '';
    $('notifBellBtn').style.display = 'inline-flex';
    $('chipName').textContent = account.name;
    $('chipEmail').textContent = account.email + ' • ' + account.referralCode;
    $('authTitle').textContent = 'Your account';
  }
  function setLoggedOut(showLogin) {
    state.account = null;
    state.token = null;
    localStorage.removeItem('xp_token');
    $('navLogoutBtn').style.display = 'none';
    $('navName').style.display = 'none';
    $('notifBellBtn').style.display = 'none';
    $('notifPanel').style.display = 'none';
    $('accountChip').style.display = 'none';
    // Clear every member-only surface so nothing from the previous
    // session lingers on screen after logout (balances, positions,
    // ledger, account details, referral data, withdrawal requests).
    $('accountInfo').innerHTML = '<p class="muted">Login to see your account.</p>';
    $('ledgerList').innerHTML = '<li class="muted">Login to see activity.</li>';
    $('posList').innerHTML = '<li class="muted">Login to see your positions.</li>';
    $('posHistory').innerHTML = '<li class="muted">No trades yet.</li>';
    $('wAtm').textContent = '—'; $('wCash').textContent = '—'; $('wRemaining').textContent = '—';
    $('homeAtm').textContent = '—'; $('homeCash').textContent = '—'; $('homeStatus').textContent = '—';
    $('homeRemaining').textContent = '—';
    $('refList').innerHTML = '<li class="muted">Login to see your referrals.</li>';
    $('myRefCode').textContent = '—'; $('refCount').textContent = '—'; $('refMilestone').textContent = '—';
    $('dashRefCode').textContent = '—'; $('dashRefCount').textContent = '—'; $('dashRefBonus').textContent = '—';
    $('dashRefList').innerHTML = '<li class="muted">Login to see your referrals.</li>';
    $('wdList').innerHTML = '<li class="muted">Login to see your requests.</li>';
    $('notifList').innerHTML = '<li class="muted">Login to see notifications.</li>';
    const badge = $('notifCount');
    if (badge) badge.style.display = 'none';
    $('profileBody').style.display = 'none';
    $('profileToggleBtn').textContent = 'Open profile';
    $('wdVerifyCard').style.display = 'none';
    $('spinList').innerHTML = '<li class="muted">Login to see your spins.</li>';
    $('cbGames').innerHTML = '<li class="muted">Login to see your games.</li>';
    $('shareRefLine').textContent = 'Login to get your personal referral code.';
    if (showLogin) {
      // Logout path: land on the Login form, never the register form.
      $('loginBox').style.display = 'block';
      $('registerBox').style.display = 'none';
      $('authTitle').textContent = 'Login';
    } else {
      // Fresh logged-out visitor: the landing is register-first.
      $('loginBox').style.display = 'none';
      $('registerBox').style.display = 'block';
      $('authTitle').textContent = 'Register';
    }
  }
  // One logout path for both buttons (account chip + top nav): end the
  // server session too (best-effort — the local token is cleared and the
  // Login form shown even if the call fails), then go back to the HOME
  // view so the user lands on the landing page with the Login form
  // visible — never stuck on the member view they were on.
  async function doLogout() {
    try { await api('/api/logout', { method: 'POST' }); } catch (e) { /* best-effort */ }
    setLoggedOut(true);
    show('home');
    msg('Logged out.');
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

  // ---------- profile area (My Account): sensitive details live here,
  // closed by default — the dashboard shows only non-sensitive content.
  $('profileToggleBtn').addEventListener('click', () => {
    const open = $('profileBody').style.display === 'none';
    $('profileBody').style.display = open ? 'block' : 'none';
    $('profileToggleBtn').textContent = open ? 'Close profile' : 'Open profile';
  });

  // ---------- notifications bell (Facebook-style): bell in the top bar
  // with the unread-count badge; tap opens the list as a dropdown panel,
  // tap again (or outside the panel) closes it.
  $('notifBellBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const panel = $('notifPanel');
    const open = panel.style.display === 'none';
    panel.style.display = open ? 'block' : 'none';
    if (open) loadNotifications();
  });
  document.addEventListener('click', (e) => {
    const panel = $('notifPanel');
    if (panel.style.display === 'none') return;
    if (e.target.closest('#notifPanel') || e.target.closest('#notifBellBtn')) return;
    panel.style.display = 'none';
  });

  // ---------- share (the site + your referral link) ----------
  $('copyLinkBtn').addEventListener('click', async () => {
    const ref = state.account ? state.account.referralCode : 'EXP-6CV2E3';
    const link = location.origin + '/?ref=' + ref;
    try {
      await navigator.clipboard.writeText(link);
      msg('Referral link copied: ' + link);
    } catch (e) {
      // Clipboard API unavailable — fall back to a prompt the user can copy from.
      const ta = document.createElement('textarea');
      ta.value = link;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); msg('Referral link copied: ' + link); } catch (e2) { msg('Copy this link: ' + link, false); }
      document.body.removeChild(ta);
    }
  });
  $('logoutBtn').addEventListener('click', doLogout);
  $('navLogoutBtn').addEventListener('click', doLogout);
  // Account chip on the home page: one tap opens My Account (the Play
  // games card is the first card there) — a second path besides the nav
  // tab, so the dashboard is unmissable on a phone.
  $('chipAccountBtn').addEventListener('click', () => show('account'));
  // Dashboard game cards (My Account view): open the real games.
  $('dashTradeBtn').addEventListener('click', () => show('trading'));
  $('dashWheelBtn').addEventListener('click', () => show('wheel'));
  $('dashCbBtn').addEventListener('click', () => show('codebreaker'));
  // Dashboard referral card (My Account view): same referral link as the
  // landing share section — location.origin + '/?ref=' + code.
  $('dashCopyRefBtn').addEventListener('click', async () => {
    const ref = state.account ? state.account.referralCode : 'EXP-6CV2E3';
    const link = location.origin + '/?ref=' + ref;
    try {
      await navigator.clipboard.writeText(link);
      msg('Referral link copied: ' + link);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = link;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); msg('Referral link copied: ' + link); } catch (e2) { msg('Copy this link: ' + link, false); }
      document.body.removeChild(ta);
    }
  });

  $('loginBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/login', { method: 'POST', body: { email: $('loginEmail').value, pin: $('loginPin').value } });
      state.token = d.token;
      localStorage.setItem('xp_token', d.token);
      setLoggedIn(d.account);
      msg('Welcome, ' + d.account.name + '.');
      // Land on the account dashboard right after login, so the games
      // (Trade / Wheel / Code Breaker) are visible immediately — the
      // user never stays stuck on the home view wondering where they are.
      show('account');
    } catch (e) { msg(errText(e), false); }
  });

  $('registerBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/register', {
        method: 'POST',
        body: {
          name: $('regName').value, email: $('regEmail').value, phone: $('regPhone').value,
          pin: $('regPin').value, referralCode: $('regRef').value, channel: $('regChannel').value,
        },
      });
      msg(d.emailSent
        ? 'Registered. Your 6-digit code was emailed to you — enter it on the Verify page.'
        : 'Registered. Your 6-digit code will be forwarded to you — enter it in the Verify section under Withdraw.');
      $('verifyEmail').value = $('regEmail').value;
      show('withdraw');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- me ----------
  async function loadMe() {
    if (!state.token) {
      $('homeAtm').textContent = '—'; $('homeCash').textContent = '—';
      $('homeStatus').textContent = '—';
      return;
    }
    try {
      const d = await api('/api/me');
      state.me = d;
      state.account = d.account;
      $('homeAtm').textContent = fmt(d.account.atmXp) + ' XP';
      $('homeCash').textContent = fmt(d.account.cashXp) + ' XP';
      $('homeStatus').textContent = d.account.status + (d.account.verified ? ' • Verified' : ' • Not verified');
      $('homeRemaining').textContent = (d.remainingUsdt !== null && d.remainingUsdt !== undefined) ? fmt(d.remainingUsdt) + ' USDT' : '—';
      $('shareRefLine').textContent = 'Your referral code: ' + d.account.referralCode + ' — share it to earn 10 XP per verified referral.';
      $('wAtm').textContent = fmt(d.account.atmXp) + ' XP';
      $('wCash').textContent = fmt(d.account.cashXp) + ' XP';
      $('wRemaining').textContent = (d.remainingUsdt !== null && d.remainingUsdt !== undefined) ? fmt(d.remainingUsdt) + ' USDT' : '—';
      $('tGame').textContent = fmt(d.account.gameXp) + ' XP';
      updateGameBalances(d.account.gameXp);
      $('myRefCode').textContent = d.account.referralCode;
      $('refCount').textContent = d.verifiedReferrals + ' verified';
      $('refMilestone').textContent = d.milestoneProgress;
      $('refList').innerHTML = d.referrals.length
        ? d.referrals.map((x) => '<li><span>' + esc(x.name) + '</span><span class="badge ' + (x.verified ? 'green' : 'gold') + '">' + (x.verified ? 'Verified' : 'Pending') + '</span></li>').join('')
        : '<li class="muted">No referrals yet.</li>';
      // Referral section under My Account (dashboard): same data as the
      // Referral tab — code, copy link, stats, referred list. The bonus
      // is flat 10 XP per verified referral, paid in Cash.
      $('dashRefCode').textContent = d.account.referralCode;
      $('dashRefCount').textContent = d.verifiedReferrals + ' verified';
      $('dashRefBonus').textContent = fmt(d.verifiedReferrals * 10) + ' XP';
      $('dashRefMilestone').textContent = d.milestoneProgress;
      $('dashRefList').innerHTML = d.referrals.length
        ? d.referrals.map((x) => '<li><span>' + esc(x.name) + '</span><span class="badge ' + (x.verified ? 'green' : 'gold') + '">' + (x.verified ? 'Verified' : 'Pending') + '</span></li>').join('')
        : '<li class="muted">No referrals yet.</li>';
      $('moveRule').textContent = d.account.feeUnlocked
        ? 'Your ATM → Cash route is unlocked (one-time fee already paid).'
        : (d.account.cashXp >= 30 || d.verifiedReferrals >= 3)
          ? 'Free route available: Cash holds 30 XP or you have 3 verified referrals.'
          : 'Free when Cash holds 30 XP or you have 3 verified referrals — otherwise a one-time 15 XP fee applies.';
      const info = $('accountInfo');
      info.innerHTML =
        '<div class="kv"><span>Name</span><b>' + esc(d.account.name) + ' ' + statusBadge(d.statusTag) + '</b></div>' +
        '<div class="kv"><span>Email</span><b>' + esc(d.account.email) + '</b></div>' +
        '<div class="kv"><span>Referral code</span><b>' + esc(d.account.referralCode) + '</b></div>' +
        '<div class="kv"><span>Status</span><b>' + esc(d.account.status) + '</b></div>' +
        '<div class="kv"><span>Verified</span><b>' + (d.account.verified ? 'Yes' : 'No') + '</b></div>' +
        '<div class="kv"><span>ATM → Cash fee</span><b>' + (d.account.feeUnlocked ? 'Unlocked' : 'Not paid yet') + '</b></div>' +
        '<div class="kv"><span>Game balance</span><b>' + fmt(d.account.gameXp) + ' XP</b></div>' +
        (d.account.goldGrams > 0 ? '<div class="kv"><span>Gold held (old)</span><b>' + fmt(d.account.goldGrams) + ' g — converts to XP once a gold price is saved</b></div>' : '');
      // Verification lives under Withdraw: show the Verify card there
      // when the account is unverified (verification is needed before
      // withdrawing), hide it once verified.
      $('wdVerifyCard').style.display = d.account.verified ? 'none' : 'block';
      if (!d.account.verified) $('verifyEmail').value = d.account.email;
      $('apCurrent').textContent = d.antiPhishingCode || 'Not set yet';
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
  $('verifyPageBtn').addEventListener('click', async () => {
    try { await doVerify($('verifyEmail').value, $('verifyCode').value); } catch (e) { msg(errText(e), false); }
  });
  $('verifyResendBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/resend-code', { method: 'POST', body: { email: $('verifyEmail').value, channel: $('verifyChannel').value } });
      msg(d.emailSent ? 'A new code was emailed to you.' : 'A new code was generated. Ask the owner to forward it.');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- change PIN ----------
  $('cpBtn').addEventListener('click', async () => {
    if ($('cpNew').value !== $('cpConfirm').value) { msg('New PINs do not match.', false); return; }
    try {
      const d = await api('/api/change-pin', { method: 'POST', body: { currentPin: $('cpCurrent').value, newPin: $('cpNew').value } });
      msg('PIN changed. Withdrawals are locked until ' + new Date(d.withdrawLockedUntil).toLocaleString() + '.');
      $('cpCurrent').value = ''; $('cpNew').value = ''; $('cpConfirm').value = '';
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- anti-phishing phrase ----------
  $('apBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/anti-phishing', { method: 'POST', body: { pin: $('apPin').value, phrase: $('apPhrase').value } });
      $('apCurrent').textContent = d.phrase || 'Not set yet';
      $('apPhrase').value = ''; $('apPin').value = '';
      msg(d.phrase ? 'Security phrase saved. Every code email will show it.' : 'Security phrase removed.');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- notifications (bell + feed, derived from the ledger) ----------
  async function loadNotifCount() {
    if (!state.token) return;
    try {
      const d = await api('/api/notifications');
      const badge = $('notifCount');
      if (d.unseenCount > 0) {
        badge.textContent = d.unseenCount > 99 ? '99+' : String(d.unseenCount);
        badge.style.display = '';
      } else {
        badge.style.display = 'none';
      }
    } catch (e) { /* ignore */ }
  }
  async function loadNotifications() {
    if (!state.token) return;
    try {
      const d = await api('/api/notifications');
      $('notifList').innerHTML = d.notifications.length
        ? d.notifications.map((n) => '<li><span><b>' + esc(n.title) + '</b> — ' + esc(n.text) +
            '<br><span class="muted">' + new Date(n.createdAt).toLocaleString() + '</span></span>' +
            '<span>' + (n.amount ? (n.amount >= 0 ? '+' : '') + fmt(n.amount) + ' XP ' : '') +
            (n.seen ? '' : '<span class="badge red">NEW</span>') + '</span></li>').join('')
        : '<li class="muted">No notifications yet.</li>';
      loadNotifCount();
    } catch (e) { /* ignore */ }
  }
  $('notifSeenBtn').addEventListener('click', async () => {
    try {
      await api('/api/notifications/seen', { method: 'POST', body: {} });
      loadNotifications();
      msg('All notifications marked seen.');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- leaderboard (public) ----------
  async function loadLeaderboard() {
    try {
      const d = await api('/api/leaderboard');
      $('lbReferrers').innerHTML = d.referrers.length
        ? d.referrers.map((x) => '<li><span><span class="lb-rank' + (x.rank <= 3 ? ' top' + x.rank : '') + '">' + x.rank + '</span>' + esc(x.name) + '</span><b>' + x.count + ' verified</b></li>').join('')
        : '<li class="muted">No referrers yet.</li>';
      $('lbTraders').innerHTML = d.traders.length
        ? d.traders.map((x) => '<li><span><span class="lb-rank' + (x.rank <= 3 ? ' top' + x.rank : '') + '">' + x.rank + '</span>' + esc(x.name) + '</span><b>' + fmt(x.volumeXp) + ' XP</b></li>').join('')
        : '<li class="muted">No trades yet.</li>';
      enableLbCredits($('lbReferrers'));
      enableLbCredits($('lbTraders'));
    } catch (e) { /* keep placeholders */ }
  }
  // Film-credits scroll: duplicate the rows once and animate the list upward
  // in a seamless loop (translateY -50% = exactly one set). Only when there
  // are enough rows; short lists stay static. Speed is steady (~12px/s).
  function enableLbCredits(ul) {
    if (!ul) return;
    ul.classList.remove('lb-anim');
    ul.style.animationDuration = '';
    if (ul.querySelectorAll('li').length <= 3) return;
    ul.innerHTML += ul.innerHTML;
    ul.style.animationDuration = Math.max(8, (ul.scrollHeight / 2) / 12) + 's';
    ul.classList.add('lb-anim');
  }

  // ---------- wallet ----------
  $('moveBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/move-to-cash', { method: 'POST', body: { amount: $('moveAmount').value, pin: $('movePin').value } });
      msg(d.feeCharged ? 'Moved to Cash. One-time 15 XP fee paid — the route is now unlocked.' : 'Moved to Cash.');
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  // ---------- Game balance transfers (one shared handler for the
  // transfer card in the Trade, Wheel and Code Breaker views) ----------
  // The Game balance is where games and trades draw from. Transfer
  // ATM -> Game first (minimum 10 XP, no maximum); winnings and trade
  // proceeds return here. Move back to ATM anytime, no minimum.
  function updateGameBalances(gameXp) {
    const txt = gameXp === null || gameXp === undefined ? '—' : fmt(gameXp) + ' XP';
    document.querySelectorAll('.gb-balance').forEach((el) => { el.textContent = txt; });
  }
  document.querySelectorAll('.gb-to-btn').forEach((btn) => btn.addEventListener('click', async () => {
    const card = btn.closest('.game-balance-card');
    const amount = card.querySelector('.gb-to-amt').value;
    try {
      const d = await api('/api/move-to-game', { method: 'POST', body: { amount, pin: card.querySelector('.gb-pin').value } });
      msg('Moved ' + fmt(amount) + ' XP to your Game balance — now ' + fmt(d.gameAfter) + ' XP.');
      updateGameBalances(d.gameAfter);
      loadMe();
    } catch (e) { msg(errText(e), false); }
  }));
  document.querySelectorAll('.gb-back-btn').forEach((btn) => btn.addEventListener('click', async () => {
    const card = btn.closest('.game-balance-card');
    try {
      const d = await api('/api/move-from-game', { method: 'POST', body: { amount: card.querySelector('.gb-back-amt').value, pin: card.querySelector('.gb-pin').value } });
      msg('Moved back to ATM. Game balance is now ' + fmt(d.gameAfter) + ' XP.');
      updateGameBalances(d.gameAfter);
      loadMe();
    } catch (e) { msg(errText(e), false); }
  }));
  // ---------- receiver confirm: paste a code/email, see the name first ----------
  let sendResolveTimer = null;
  let sendResolved = false;
  function updateSendBtn() {
    if (!state.token) { $('sendBtn').disabled = false; return; }
    $('sendBtn').disabled = !(sendResolved && $('sendAmount').value && $('sendPin').value);
  }
  $('sendTo').addEventListener('input', () => {
    sendResolved = false;
    updateSendBtn();
    $('sendToName').textContent = '';
    const q = $('sendTo').value.trim();
    if (!state.token || !q) return;
    clearTimeout(sendResolveTimer);
    sendResolveTimer = setTimeout(async () => {
      try {
        const d = await api('/api/resolve-account?query=' + encodeURIComponent(q));
        $('sendToName').textContent = 'Sending to: ' + d.name + ' (' + d.referralCode + ')';
        sendResolved = true;
      } catch (e) {
        $('sendToName').textContent = 'No account with that code or email.';
        sendResolved = false;
      }
      updateSendBtn();
    }, 400);
  });
  $('sendAmount').addEventListener('input', updateSendBtn);
  $('sendPin').addEventListener('input', updateSendBtn);

  $('sendBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/send-tokens', { method: 'POST', body: { to: $('sendTo').value, amount: $('sendAmount').value, pin: $('sendPin').value } });
      msg('Sent ' + fmt($('sendAmount').value) + ' XP to ' + d.receiver + ' (ATM).');
      sendResolved = false;
      $('sendToName').textContent = '';
      updateSendBtn();
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  $('buyPkr').addEventListener('input', updateBuyUsdtEq);
  $('buyMethod').addEventListener('change', updateBuyUsdtBox);
  $('buyAmount').addEventListener('input', updateBuyUsdtBox);
  $('buyUsdtCopy').addEventListener('click', async () => {
    const d = state.usdtAddr;
    if (!d || !d.address) return;
    try { await navigator.clipboard.writeText(d.address); msg('Address copied.'); }
    catch (e) { msg('Copy failed — long-press the address to copy it.', false); }
  });
  $('buyBtn').addEventListener('click', async () => {
    try {
      const method = $('buyMethod').value;
      const isUsdtLike = method === 'usdt' || method === 'pkr-usdt';
      if (isUsdtLike) {
        if (!state.usdtAddr || !state.usdtAddr.address) { msg(errText({ error: 'usdt_address_not_set' }), false); return; }
        if (!TXN_HASH_RE.test($('buyReceipt').value.trim())) { msg(errText({ error: 'txn_hash_invalid' }), false); return; }
      }
      const d = await api('/api/token-purchase', { method: 'POST', body: { amountXp: $('buyAmount').value, amountPkr: isUsdtLike ? 0 : $('buyPkr').value, method, receiptRef: $('buyReceipt').value } });
      msg(method === 'pkr-usdt' && d.usdtAmount
        ? 'Purchase submitted — pehle Binance/Bitget P2P se USDT khareedein, phir $' + fmt(d.usdtAmount) + ' USDT oopar wale address par BEP20 se bhej dein. Owner BscScan par verify kar ke XP issue karega.'
        : method === 'usdt' && d.usdtAmount
        ? 'Purchase submitted — send $' + fmt(d.usdtAmount) + ' USDT to the address above, then the owner verifies it on BscScan. XP is issued to your ATM after verification.'
        : 'Purchase submitted. XP is issued to your ATM after the owner verifies the payment.');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- Trade terminal (markets XP + BTC + Gold: LONG/SHORT, leverage, TP/SL) ----------
  // Three markets, same model: margin is staked in XP from the Game
  // balance. XP positions price XP in PKR internally; BTC and Gold
  // positions price live BTC/USDT and PAXG/USDT from Binance — the margin
  // is converted to USDT at the live XP price, P/L is computed in USDT
  // and credited back to the Game balance in XP at the live XP price on
  // close. No real BTC or Gold is bought or sold on an exchange — this
  // is the site's own terminal. Gold is the DEFAULT market (owner order
  // 2026-12-06): the XP candle history is a dead flat line (18/18 flat
  // 1h candles split across the 6 Dec repricing step, 66.47 -> 368.21),
  // so the XP chart looked broken and never moved; the Gold chart opens
  // on 100 live PAXG klines and looks like a real market.
  state.tradeDir = 'long';
  state.tradeLev = 10;
  state.tradeMm = 'isolated';
  state.tradeTf = '15m';
  state.tradeMarket = 'gold';
  state.chartMode = 'candle';
  state.showMA = false;
  state.heroCandles = null;
  state.xpCandles = null;
  state.btcCandles = null;
  state.goldCandles = null;
  state.goldMode = null; // 'candles' | 'line' (gold line fallback)
  let posPoll = null;
  function stopPosPoll() { if (posPoll) { clearInterval(posPoll); posPoll = null; } }

  // Chart label: XP market keeps "1 XP = 1.3333 USDT"; BTC market shows
  // "1 BTC = $X" and Gold shows "1 oz Gold = $X" (live prices in USDT),
  // one line, nowrap.
  function updateTradePrices() {
    const xp = state.xp;
    if (!xp) return;
    if (state.tradeMarket === 'gold') {
      const g = xp.goldUsd;
      $('tPriceLabel').textContent = '1 oz Gold price';
      $('tUsdLabel').textContent = '1 oz Gold (USDT)';
      $('tXpPrice').textContent = g ? '1 oz Gold = $' + fmt(g) : '—';
      $('tXpUsd').textContent = g ? '$' + fmt(g) + ' USDT' : '—';
      // 24h High / Low + change from the live PAXG klines (last ~24h);
      // the gold line fallback (sampled prices) works the same way.
      const d = state.market && state.market.PAXGUSDT;
      const closes = d && d.mode === 'candles' && d.candles
        ? d.candles.slice(-96).map((c) => c.c)
        : d && d.mode === 'line' && d.prices ? d.prices.slice(-96).map((p) => p.p) : [];
      if (closes.length >= 2) {
        $('tXp24hHL').textContent = '$' + fmt(Math.max.apply(null, closes)) + ' / $' + fmt(Math.min.apply(null, closes)) + ' USDT';
        const chg = ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100;
        const t24 = $('tXp24h');
        t24.textContent = (chg >= 0 ? '+' : '') + fmt(chg) + '%';
        t24.className = chg >= 0 ? 'g' : 'r';
        $('tXp24hSince').textContent = 'Last 24 hours (Binance PAXG/USDT).';
      } else {
        $('tXp24hHL').textContent = '—';
        $('tXp24h').textContent = '—';
        $('tXp24hSince').textContent = 'Gold candles are loading.';
      }
    } else if (state.tradeMarket === 'btc') {
      const b = xp.btcUsd;
      $('tPriceLabel').textContent = '1 BTC price';
      $('tUsdLabel').textContent = '1 BTC (USDT)';
      $('tXpPrice').textContent = b ? '1 BTC = $' + fmt(b) : '—';
      $('tXpUsd').textContent = b ? '$' + fmt(b) + ' USDT' : '—';
      // 24h High / Low + change from the live BTC klines (last ~24h).
      // state.market.BTCUSDT is the whole /api/market-candles response
      // object ({mode, candles}), not the candle array itself — slicing
      // the object threw and left the chart stuck on the old market.
      const d = state.market && state.market.BTCUSDT;
      const win = d && d.mode === 'candles' && d.candles
        ? d.candles.slice(-96)
        : d && d.mode === 'line' && d.prices ? d.prices.slice(-96).map((p) => ({ t: p.t, c: p.p })) : [];
      if (win.length >= 2) {
        const closes = win.map((c) => c.c);
        $('tXp24hHL').textContent = '$' + fmt(Math.max.apply(null, closes)) + ' / $' + fmt(Math.min.apply(null, closes)) + ' USDT';
        const chg = heroAssetChange(win);
        const chgTxt = chg === null ? '—' : (chg >= 0 ? '+' : '') + fmt(chg) + '%';
        const t24 = $('tXp24h');
        t24.textContent = chgTxt;
        t24.className = chg === null ? '' : (chg >= 0 ? 'g' : 'r');
        $('tXp24hSince').textContent = 'Last 24 hours (Binance BTC/USDT).';
      } else {
        $('tXp24hHL').textContent = '—';
        $('tXp24h').textContent = '—';
        $('tXp24hSince').textContent = 'BTC candles are loading.';
      }
    } else {
      $('tPriceLabel').textContent = '1 XP price';
      $('tUsdLabel').textContent = '1 XP (USDT)';
      $('tXpPrice').textContent = formatXpPriceLanding(xp);
      $('tXpUsd').textContent = xp.xpUsdt ? fmtUsdt4(xp.xpUsdt) + ' USDT' : '—';
    }
    if (state.me) $('tGame').textContent = fmt(state.me.account.gameXp) + ' XP';
    updatePosPreview();
  }
  function updatePosPreview() {
    const xp = state.xp;
    const margin = parseFloat($('posMargin').value);
    if (!xp || !xp.xpUsdt || !margin || margin <= 0) { $('posPreview').textContent = 'Notional: —'; return; }
    const notional = margin * xp.xpUsdt * state.tradeLev;
    const btcSize = state.tradeMarket === 'btc' && xp.btcUsd
      ? ' ≈ ' + (notional / xp.btcUsd).toFixed(6) + ' BTC' : '';
    const goldSize = state.tradeMarket === 'gold' && xp.goldUsd
      ? ' ≈ ' + (notional / xp.goldUsd).toFixed(4) + ' oz' : '';
    $('posPreview').textContent = 'Notional: ' + fmt(notional) + ' USDT (' + fmt(margin) + ' XP × ' + state.tradeLev + 'x @ ' + fmtUsdt4(xp.xpUsdt) + ' USDT)' + btcSize + goldSize;
    $('posOpenBtn').textContent = 'Open ' + state.tradeDir.toUpperCase() + ' ' + state.tradeLev + 'x';
  }
  // Bucket 15m candles into a longer timeframe (n consecutive candles
  // into one OHLC candle) — used for the BTC chart, whose source is the
  // 15m Binance klines.
  function bucketCandles(candles, n) {
    if (!candles || n <= 1) return candles || [];
    const out = [];
    for (let i = 0; i < candles.length; i += n) {
      const g = candles.slice(i, i + n);
      if (!g.length) continue;
      out.push({
        t: g[0].t,
        o: g[0].o,
        h: Math.max.apply(null, g.map((c) => c.h)),
        l: Math.min.apply(null, g.map((c) => c.l)),
        c: g[g.length - 1].c,
        v: g.reduce((s, c) => s + (c.v || 0), 0),
      });
    }
    return out;
  }
  // Draw the terminal chart for whichever market is active. cv is the
  // canvas to draw on — the terminal's own chart by default; the account
  // dashboard passes its own canvas to reuse this renderer.
  function drawTerminalChart(cv) {
    if (state.tradeMarket === 'btc') {
      const raw = state.btcCandles || [];
      const n = state.tradeTf === '1h' ? 4 : state.tradeTf === '1d' ? 96 : 1;
      drawXpChart(bucketCandles(raw, n), state.xp && state.xp.btcUsd, cv,
        (v) => '$' + fmt(v), 'Live BTC candles are loading — showing the live price.');
    } else if (state.tradeMarket === 'gold') {
      const raw = state.goldCandles || [];
      const n = state.tradeTf === '1h' ? 4 : state.tradeTf === '1d' ? 96 : 1;
      drawXpChart(bucketCandles(raw, n), state.xp && state.xp.goldUsd, cv,
        (v) => '$' + fmt(v), 'Live Gold candles are loading — showing the live price.');
    } else {
      drawXpChart(state.xpCandles || [], state.xp && state.xp.xpPkr, cv);
    }
  }
  async function loadBtcCandles() {
    try {
      // Reuse the landing's live BTC klines when present, else fetch them.
      // state.market.BTCUSDT is the whole /api/market-candles response
      // object ({mode, candles}), not the candle array itself — the old
      // code treated it as an array and always refetched.
      const d0 = state.market && state.market.BTCUSDT;
      let list = null;
      if (d0 && d0.mode === 'candles' && d0.candles && d0.candles.length) list = d0.candles;
      else if (d0 && d0.mode === 'line' && d0.prices && d0.prices.length) list = d0.prices.map((p) => ({ t: p.t, o: p.p, h: p.p, l: p.p, c: p.p, v: 0 }));
      if (!list) {
        const d = await api('/api/market-candles?symbol=BTCUSDT');
        if (d.mode === 'candles') list = d.candles || [];
        else list = (d.prices || []).map((p) => ({ t: p.t, o: p.p, h: p.p, l: p.p, c: p.p, v: 0 }));
      }
      state.btcCandles = list || [];
    } catch (e) { /* keep last good candles */ }
    // Always draw — even when the fetch failed, the chart shows the live
    // price line with an honest note instead of a stale drawing.
    drawTerminalChart();
    drawDashTradeChart();
    $('tNote').textContent = (state.btcCandles && state.btcCandles.length < 2)
      ? 'Live BTC candles are loading — showing the live price.'
      : 'Live BTC candles from Binance (BTC/USDT, 15m). Chart prices in USDT.' + (state.marketStale ? ' (showing last saved values)' : '');
  }
  async function loadGoldCandles() {
    try {
      // Reuse the landing's live PAXG klines when present, else fetch them.
      // When PAXG klines are unavailable the endpoint returns a live line
      // from sampled gold prices — convert it to 1-point candles so the
      // same chart renderer draws it.
      const d0 = state.market && state.market.PAXGUSDT;
      let list = null, mode = null;
      if (d0 && d0.mode === 'candles' && d0.candles && d0.candles.length) { list = d0.candles; mode = 'candles'; }
      else if (d0 && d0.mode === 'line' && d0.prices && d0.prices.length) { list = d0.prices.map((p) => ({ t: p.t, o: p.p, h: p.p, l: p.p, c: p.p, v: 0 })); mode = 'line'; }
      if (!list) {
        const d = await api('/api/market-candles?symbol=PAXGUSDT');
        if (d.mode === 'candles') { list = d.candles || []; mode = 'candles'; }
        else { list = (d.prices || []).map((p) => ({ t: p.t, o: p.p, h: p.p, l: p.p, c: p.p, v: 0 })); mode = 'line'; }
      }
      state.goldCandles = list || [];
      state.goldMode = mode;
    } catch (e) { /* keep last good candles */ }
    // Always draw — even when the fetch failed, the chart shows the live
    // price line with an honest note instead of a stale drawing.
    drawTerminalChart();
    drawDashTradeChart();
    $('tNote').textContent = (state.goldCandles && state.goldCandles.length < 2)
      ? 'Live Gold candles are loading — showing the live price.'
      : state.goldMode === 'line'
      ? 'Gold chart is a live line from sampled gold prices (PAXG candles unavailable). Chart prices in USDT.'
      : 'Live Gold candles from Binance (PAXG/USDT, 15m). Chart prices in USDT.' + (state.marketStale ? ' (showing last saved values)' : '');
  }
  function loadTerminalChart() {
    if (state.tradeMarket === 'btc') loadBtcCandles();
    else if (state.tradeMarket === 'gold') loadGoldCandles();
    else loadXpCandles();
  }
  // Account dashboard trade display: the SAME terminal chart renderer,
  // drawn onto the dashboard canvas for whichever market is selected.
  // Redrawn when the account view opens, when the market changes, and
  // whenever fresh candles arrive — so the trade display is live under
  // the account, not just a button to the terminal.
  function drawDashTradeChart() {
    const cv = $('dashTradeChart');
    if (!cv) return;
    drawTerminalChart(cv);
    const m = state.tradeMarket;
    const note = $('dashTradeNote');
    if (note) {
      note.textContent = m === 'btc' ? 'Live BTC candles from Binance (BTC/USDT, 15m).'
        : m === 'gold' ? (state.goldMode === 'line' ? 'Gold chart is a live line from sampled gold prices (PAXG candles unavailable).' : 'Live Gold candles from Binance (PAXG/USDT, 15m).')
        : 'Live XP candles from prices sampled by this server.';
    }
    const mk = $('dashTradeMarket');
    if (mk) mk.textContent = m === 'btc' ? 'BTC / USDT — live' : m === 'gold' ? 'Gold (PAXG) / USDT — live' : 'XP — live';
  }
  function setTradeMarket(market) {
    state.tradeMarket = market;
    document.querySelectorAll('.mkt-btn').forEach((x) => x.classList.toggle('active', x.dataset.market === market));
    updateTradePrices();
    loadTerminalChart();
    drawDashTradeChart();
  }
  document.querySelectorAll('.mkt-btn').forEach((b) => b.addEventListener('click', () => setTradeMarket(b.dataset.market)));
  async function loadXpCandles() {
    try {
      const d = await api('/api/xp-candles?timeframe=' + state.tradeTf);
      state.xpCandles = d.candles || [];
      state.heroCandles = state.xpCandles;
      // The terminal canvas shows the XP chart only when XP is the active
      // market. At boot the market is Gold, so the flat XP line must not
      // be painted onto the terminal canvas — the Gold chart is what the
      // user sees when the tab opens.
      if (state.tradeMarket === 'xp') drawXpChart(state.xpCandles, d.currentPricePkr);
      drawTradePreview();
      drawDashTradeChart();
      renderMarketTable(); // live markets table (XP sparkline)
      $('tNote').textContent = (d.candles && d.candles.length < 2)
        ? 'Candles are built from the XP price sampled by this server; history is still growing. Chart prices in USDT.'
        : 'Live XP candles from prices sampled by this server. Chart prices in USDT.' + (d.stale ? ' (showing last saved values)' : '');
    } catch (e) { /* keep placeholders */ }
  }
  async function loadTerminal() {
    // Draw FIRST from the candles the boot already cached, so the chart is
    // visible the moment the tab opens — never a stale boot drawing or a
    // blank canvas while the live data loads. Then refresh the candles and
    // the live prices, and redraw with the fresh price.
    drawTerminalChart();
    loadTerminalChart();
    await loadPrices(); // first, so the USD rate is set before the chart draws
    drawTerminalChart();
    loadPositions();
    stopPosPoll();
    posPoll = setInterval(() => { loadTerminalChart(); loadPositions(); }, 30000);
  }
  async function loadPositions() {
    if (!state.token) return;
    try {
      const d = await api('/api/positions');
      if (d.gameXp != null) { $('tGame').textContent = fmt(d.gameXp) + ' XP'; updateGameBalances(d.gameXp); }
      const posRow = (p) => {
        const pnl = p.pnlXp >= 0 ? '+' + fmt(p.pnlXp) : '−' + fmt(Math.abs(p.pnlXp));
        const mkt = p.market || 'xp';
        if (mkt === 'btc' || mkt === 'gold') {
          const label = mkt === 'btc' ? 'BTC' : 'Gold';
          const usd = (v) => v === null || v === undefined ? '—' : '$' + fmt(v);
          return '<div class="pos-row"><div><b>' + label + ' ' + p.direction.toUpperCase() + ' ' + p.leverage + 'x ' + p.marginMode + '</b> — ' + fmt(p.marginXp) + ' XP @ ' + usd(p.entryPriceUsdt) + ' USDT' +
            '<br><span class="muted">Now ' + usd(p.currentPriceUsdt) + ' • Liq ' + usd(p.liquidationPriceUsdt) + ' USDT' + (p.tpPriceUsdt ? ' • TP ' + usd(p.tpPriceUsdt) : '') + (p.slPriceUsdt ? ' • SL ' + usd(p.slPriceUsdt) : '') + ' • P/L ' + (p.pnlUsdt >= 0 ? '+' : '') + fmt(p.pnlUsdt) + ' USDT</span></div>' +
            '<div style="text-align:right"><b class="' + (p.pnlXp >= 0 ? 'g' : 'r') + '">' + pnl + ' XP</b><br><button class="btn ghost" data-pos-close="' + p.id + '">Close</button></div></div>';
        }
        return '<div class="pos-row"><div><b>' + p.direction.toUpperCase() + ' ' + p.leverage + 'x ' + p.marginMode + '</b> — ' + fmt(p.marginXp) + ' XP @ ' + pkrToUsdt(p.entryPricePkr) + ' USDT' +
          '<br><span class="muted">Now ' + pkrToUsdt(p.currentPricePkr) + ' USDT • Liq ' + pkrToUsdt(p.liquidationPricePkr) + ' USDT' + (p.tpPricePkr ? ' • TP ' + pkrToUsdt(p.tpPricePkr) : '') + (p.slPricePkr ? ' • SL ' + pkrToUsdt(p.slPricePkr) : '') + '</span></div>' +
          '<div style="text-align:right"><b class="' + (p.pnlXp >= 0 ? 'g' : 'r') + '">' + pnl + ' XP</b><br><button class="btn ghost" data-pos-close="' + p.id + '">Close</button></div></div>';
      };
      $('posList').innerHTML = d.open.length
        ? d.open.map(posRow).join('')
        : '<p class="muted">No open positions.</p>';
      document.querySelectorAll('[data-pos-close]').forEach((el) => el.addEventListener('click', async () => {
        try {
          const r = await api('/api/positions/close', { method: 'POST', body: { positionId: el.dataset.posClose } });
          msg(r.alreadyClosed ? 'That position was already closed (' + (r.closeReason || 'closed') + '). P/L ' + fmt(r.pnlXp) + ' XP.' : 'Position closed. P/L ' + fmt(r.pnlXp) + ' XP.');
          loadPositions(); loadMe();
        } catch (e) { msg(errText(e), false); }
      }));
      $('posHistory').innerHTML = d.closed.length
        ? d.closed.map((p) => {
            const mkt = p.market || 'xp';
            const label = mkt === 'btc'
              ? 'BTC ' + p.direction.toUpperCase() + ' ' + p.leverage + 'x • ' + fmt(p.marginXp) + ' XP @ $' + fmt(p.entryPriceUsdt) + ' USDT'
              : mkt === 'gold'
              ? 'Gold ' + p.direction.toUpperCase() + ' ' + p.leverage + 'x • ' + fmt(p.marginXp) + ' XP @ $' + fmt(p.entryPriceUsdt) + ' USDT'
              : p.direction.toUpperCase() + ' ' + p.leverage + 'x • ' + fmt(p.marginXp) + ' XP @ ' + pkrToUsdt(p.entryPricePkr) + ' USDT';
            return '<li><span>' + label + ' • ' + esc(p.closeReason || 'closed') + '</span><b class="' + (p.pnlXp >= 0 ? 'g' : 'r') + '">' + (p.pnlXp >= 0 ? '+' : '') + fmt(p.pnlXp) + ' XP</b></li>';
          }).join('')
        : '<li class="muted">No trades yet.</li>';
    } catch (e) { /* ignore */ }
  }
  // Direction / leverage / margin-mode / timeframe / chart toggles.
  function setDir(dir) {
    state.tradeDir = dir;
    $('dirLongBtn').classList.toggle('active', dir === 'long');
    $('dirShortBtn').classList.toggle('active', dir === 'short');
    $('posTp').placeholder = dir === 'long' ? 'Above entry for LONG' : 'Below entry for SHORT';
    $('posSl').placeholder = dir === 'long' ? 'Below entry for LONG' : 'Above entry for SHORT';
    updatePosPreview();
  }
  $('dirLongBtn').addEventListener('click', () => setDir('long'));
  $('dirShortBtn').addEventListener('click', () => setDir('short'));
  document.querySelectorAll('.lev-btn').forEach((b) => b.addEventListener('click', () => {
    state.tradeLev = parseInt(b.dataset.lev, 10);
    document.querySelectorAll('.lev-btn').forEach((x) => x.classList.toggle('active', x === b));
    updatePosPreview();
  }));
  document.querySelectorAll('.mm-btn').forEach((b) => b.addEventListener('click', () => {
    state.tradeMm = b.dataset.mm;
    document.querySelectorAll('.mm-btn').forEach((x) => x.classList.toggle('active', x === b));
  }));
  document.querySelectorAll('.tf-btn').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.tf) {
      state.tradeTf = b.dataset.tf;
      document.querySelectorAll('.tf-btn[data-tf]').forEach((x) => x.classList.toggle('active', x === b));
      loadTerminalChart();
    } else if (b.dataset.chart) {
      state.chartMode = b.dataset.chart;
      document.querySelectorAll('.tf-btn[data-chart]').forEach((x) => x.classList.toggle('active', x === b));
      drawTerminalChart();
    } else if (b.dataset.ma !== undefined) {
      state.showMA = !state.showMA;
      b.classList.toggle('active', state.showMA);
      drawTerminalChart();
    }
  }));
  $('posMargin').addEventListener('input', updatePosPreview);
  // Initial toggle state: LONG, 10x (HTML default), Isolated, 15m, candles.
  setDir('long');
  document.querySelector('.tf-btn[data-chart="candle"]').classList.add('active');
  $('posOpenBtn').addEventListener('click', async () => {
    // TP / SL are typed in USDT (the chart axis unit). For XP the server
    // stores prices in PKR internally, so convert at submit time. For BTC
    // and Gold the server stores USDT directly — send the typed values as-is.
    const rate = state.xp && state.xp.usdPkr;
    const tpUsdt = parseFloat($('posTp').value);
    const slUsdt = parseFloat($('posSl').value);
    const isUsdt = state.tradeMarket === 'btc' || state.tradeMarket === 'gold';
    if ((tpUsdt || slUsdt) && !isUsdt && !rate) { msg('Live price unavailable — try again in a moment.', false); return; }
    try {
      const d = await api('/api/positions/open', {
        method: 'POST',
        body: {
          market: state.tradeMarket,
          direction: state.tradeDir,
          marginXp: $('posMargin').value,
          leverage: state.tradeLev,
          marginMode: state.tradeMm,
          tp: tpUsdt ? (isUsdt ? tpUsdt : Math.round(tpUsdt * rate * 100) / 100) : null,
          sl: slUsdt ? (isUsdt ? slUsdt : Math.round(slUsdt * rate * 100) / 100) : null,
        },
      });
      const entryTxt = isUsdt ? '$' + fmt(d.entryPriceUsdt) + ' USDT' : pkrToUsdt(d.entryPricePkr) + ' USDT';
      const mktTxt = state.tradeMarket === 'btc' ? 'BTC ' : state.tradeMarket === 'gold' ? 'Gold ' : '';
      msg('Position opened: ' + mktTxt + d.direction.toUpperCase() + ' ' + d.leverage + 'x, ' + fmt(d.marginXp) + ' XP @ ' + entryTxt + '.');
      loadPositions(); loadMe();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- wheel ----------
  // The real game wheel: the same disc as the demo previews (gold border,
  // red pin, 10x hub, numbers 0–9), built once at load so it is visible
  // the moment the Lucky Wheel tab opens — number 0 resting at the top.
  // It moves ONLY on a real spin, to the number the server returns.
  let wheelGameAngle = 0, wheelSpinning = false;
  buildWheelDisc($('wheelGameDisc'));
  function spinGameWheelTo(n) {
    const disc = $('wheelGameDisc');
    if (!disc) return;
    if (reducedMotion()) {
      // No animation: snap to the result instantly, result shown as text.
      disc.style.transition = 'none';
      wheelGameAngle = wheelNextAngle(n, wheelGameAngle, 0);
      disc.style.transform = 'rotate(' + wheelGameAngle + 'deg)';
      markWheelLanded(disc, n);
      void disc.offsetWidth; // reflow so the transition restore takes effect
      disc.style.transition = '';
      return;
    }
    // Two extra full turns, then land on the server's number.
    wheelGameAngle = wheelNextAngle(n, wheelGameAngle, 2);
    disc.style.transform = 'rotate(' + wheelGameAngle + 'deg)';
    markWheelLanded(disc, n);
  }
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
    if (wheelSpinning) return; // one spin at a time
    wheelSpinning = true;
    $('spinBtn').disabled = true;
    try {
      const d = await api('/api/wheel', { method: 'POST', body: { pick: state.wheelPick, bet: $('wheelBet').value } });
      // The wheel is a DISPLAY of the server's result: spin it to the
      // number the server returned, and show the outcome when the pin
      // lands (after the 1.4s disc transition).
      spinGameWheelTo(d.result);
      const settle = () => {
        $('wheelResult').textContent = d.won
          ? 'Pin landed on ' + d.result + ' — 10x! You won ' + fmt(d.payout) + ' XP.'
          : 'Pin landed on ' + d.result + ' — bet lost.';
        $('wheelResult').style.color = d.won ? '#007a46' : '#e63946';
        $('spinList').innerHTML = '<li><span>Pick ' + d.pick + ' → ' + d.result + '</span><b>' + (d.won ? '+' + fmt(d.payout) : '−' + fmt($('wheelBet').value)) + ' XP</b></li>' + $('spinList').innerHTML;
        loadMe();
        wheelSpinning = false;
        $('spinBtn').disabled = false;
      };
      if (reducedMotion()) settle();
      else setTimeout(settle, 1450);
    } catch (e) {
      msg(errText(e), false);
      wheelSpinning = false;
      $('spinBtn').disabled = false;
    }
  });

  // ---------- code breaker ----------
  state.cbGameId = null;
  function renderCbGames(games) {
    $('cbGames').innerHTML = games.length
      ? games.map((g) => '<li><span>Stake ' + fmt(g.stake) + ' XP • ' + g.attemptsUsed + ' tries</span><b>' + g.status.toUpperCase() + (g.status === 'won' ? ' +' + fmt(g.payout) + ' XP' : '') + '</b></li>').join('')
      : '<li class="muted">No games yet.</li>';
  }
  async function loadCbGames() {
    if (!state.token) return;
    try {
      const d = await api('/api/codebreaker/history');
      renderCbGames(d.games);
    } catch (e) { /* ignore */ }
  }
  $('cbStartBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/codebreaker/start', { method: 'POST', body: { stake: $('cbStake').value } });
      state.cbGameId = d.gameId;
      $('cbPlay').style.display = 'block';
      $('cbLeft').textContent = d.attemptsLeft;
      $('cbResult').textContent = 'Game started — guess the 4-digit code.';
      $('cbResult').style.color = '';
      $('cbGuesses').innerHTML = '';
      $('cbGuess').value = '';
      $('cbGuessBtn').disabled = false;
      loadCbGames();
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  $('cbGuessBtn').addEventListener('click', async () => {
    if (!state.cbGameId) { msg('Start a game first.', false); return; }
    const guess = $('cbGuess').value.trim();
    try {
      const d = await api('/api/codebreaker/guess', { method: 'POST', body: { gameId: state.cbGameId, guess } });
      $('cbLeft').textContent = d.attemptsLeft;
      $('cbGuesses').innerHTML = '<li><span>' + esc(guess) + '</span><b>' + d.exact + ' exact • ' + d.partial + ' partial</b></li>' + $('cbGuesses').innerHTML;
      $('cbGuess').value = '';
      if (d.status === 'won') {
        $('cbResult').textContent = 'Solved! The code was ' + d.secret + ' — you won ' + fmt(d.payout) + ' XP.';
        $('cbResult').style.color = '#007a46';
        $('cbGuessBtn').disabled = true;
      } else if (d.status === 'lost') {
        $('cbResult').textContent = 'Out of tries — the code was ' + d.secret + '. Stake lost.';
        $('cbResult').style.color = '#e63946';
        $('cbGuessBtn').disabled = true;
      } else {
        $('cbResult').textContent = d.exact + ' exact, ' + d.partial + ' partial — ' + d.attemptsLeft + ' tries left.';
        $('cbResult').style.color = '';
      }
      loadCbGames();
      loadMe();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- withdrawals (two-step: PIN, then emailed OTP) ----------
  async function loadPayoutAccounts() {
    if (!state.token) return;
    try {
      const d = await api('/api/payout-accounts');
      const sel = $('wdSaved');
      const cur = sel.value;
      sel.innerHTML = '<option value="">Use a new wallet address below</option>' +
        d.payoutAccounts.map((p) => '<option value="' + p.id + '">Wallet • ' + esc(p.number) + '</option>').join('');
      if (d.payoutAccounts.some((p) => String(p.id) === cur)) sel.value = cur;
      $('paList').innerHTML = d.payoutAccounts.length
        ? d.payoutAccounts.map((p) => '<li><span>Wallet • ' + esc(p.number) + '</span><button class="btn ghost" data-pa-del="' + p.id + '">Delete</button></li>').join('')
        : '<li class="muted">No saved wallet addresses yet.</li>';
      document.querySelectorAll('[data-pa-del]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/payout-accounts/' + el.dataset.paDel, { method: 'DELETE' }); msg('Payout account deleted.'); loadPayoutAccounts(); } catch (e) { msg(errText(e), false); }
      }));
    } catch (e) { /* ignore */ }
  }
  $('wdSaved').addEventListener('change', async () => {
    const id = $('wdSaved').value;
    if (!id) { $('wdNumber').disabled = false; return; }
    try {
      const d = await api('/api/payout-accounts');
      const p = d.payoutAccounts.find((x) => String(x.id) === id);
      if (p) {
        $('wdNumber').value = p.number;
        $('wdNumber').disabled = true;
      }
    } catch (e) { /* ignore */ }
  });
  $('paBtn').addEventListener('click', async () => {
    try {
      if (!EVM_ADDR_RE.test($('paNumber').value.trim())) { msg(errText({ error: 'wallet_address_invalid' }), false); return; }
      await api('/api/payout-accounts', { method: 'POST', body: { method: 'wallet', number: $('paNumber').value, pin: $('paPin').value } });
      msg('Wallet address saved.');
      $('paNumber').value = ''; $('paPin').value = '';
      loadPayoutAccounts();
    } catch (e) { msg(errText(e), false); }
  });
  $('wdBtn').addEventListener('click', async () => {
    try {
      const body = { amount: $('wdAmount').value, pin: $('wdPin').value, source: (document.querySelector('input[name="wdSource"]:checked') || {}).value || 'cash' };
      const savedId = $('wdSaved').value;
      if (savedId) body.payoutAccountId = savedId;
      else {
        if (!EVM_ADDR_RE.test($('wdNumber').value.trim())) { msg(errText({ error: 'wallet_address_invalid' }), false); return; }
        body.walletAddress = $('wdNumber').value;
      }
      const d = await api('/api/withdraw', { method: 'POST', body });
      if (d.status === 'awaiting_member_otp') {
        $('wdOtpBox').style.display = 'block';
        msg(d.emailSent
          ? 'PIN accepted. A 6-digit code was emailed to your registered email — enter it to place this withdrawal.'
          : 'PIN accepted. A 6-digit code was generated — ask the owner to forward it, then enter it below.');
      } else {
        msg('Withdrawal requested. Status will appear below.');
      }
      loadWithdrawals(); loadMe();
    } catch (e) {
      if (e && e.error === 'withdraw_locked' && e.unlockAt) {
        msg('Withdrawals are locked until ' + new Date(e.unlockAt).toLocaleString() + ' (24 hours after your PIN change).', false);
      } else {
        msg(errText(e), false);
      }
    }
  });
  $('wdOtpBtn').addEventListener('click', async () => {
    try {
      await api('/api/withdraw/confirm', { method: 'POST', body: { code: $('wdOtp').value } });
      msg('Withdrawal placed. It is now pending owner approval.');
      $('wdOtpBox').style.display = 'none';
      $('wdOtp').value = '';
      loadWithdrawals(); loadMe();
    } catch (e) { msg(errText(e), false); }
  });
  async function loadWithdrawals() {
    if (!state.token) return;
    loadPayoutAccounts();
    try {
      const me = await api('/api/me');
      $('wdCashBal').textContent = fmt(me.account.cashXp) + ' XP';
      $('wdGameBal').textContent = fmt(me.account.gameXp) + ' XP';
    } catch (e) { /* ignore */ }
    try {
      const d = await api('/api/withdrawals');
      $('wdList').innerHTML = d.withdrawals.length
        ? d.withdrawals.map((w) => '<li><span>Wallet • ' + (w.source === 'game' ? 'Game' : 'Cash') + ' • ' + fmt(w.amount_xp) + ' XP • ' + esc(w.account_number) + '</span><span class="status ' + (w.status === 'awaiting_member_otp' ? 'pending' : w.status) + '">' + (w.status === 'awaiting_member_otp' ? 'AWAITING CODE' : w.status.toUpperCase()) + '</span></li>').join('')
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
    ['ownerCodesCard', 'ownerPanels', 'ownerPanels2', 'ownerPanels3', 'ownerPanels4', 'ownerPanels5', 'ownerSupplyCard', 'ownerAccountDetailWrap'].forEach((id) => { $(id).style.display = 'none'; });
    show('home');
  });
  $('ownerRefreshBtn').addEventListener('click', openOwner);

  async function openOwner() {
    $('ownerLoginBox').style.display = 'none';
    $('ownerBody').style.display = 'block';
    ['ownerCodesCard', 'ownerPanels', 'ownerPanels2', 'ownerPanels3', 'ownerPanels4', 'ownerPanels5', 'ownerSupplyCard'].forEach((id) => { $(id).style.display = 'block'; });
    try {
      const d = await api('/api/owner/overview', { owner: true });
      const c = d.counts;
      $('oAccounts').textContent = c.accounts;
      $('oVerified').textContent = c.verified;
      $('oAtm').textContent = fmt(c.total_atm) + ' XP';
      $('oCash').textContent = fmt(c.total_cash) + ' XP';
      $('oPendWd').textContent = c.pending_withdrawals;
      $('oPendPur').textContent = c.pending_purchases;
      // Fixed-supply card: total is 10,000 XP by definition; the card
      // shows the live split (house vs members vs open margins) and a
      // warning if the actual total ever drifts.
      try {
        const s = await api('/api/owner/supply', { owner: true });
        $('oSupplyTotal').textContent = fmt(s.totalSupply) + ' XP (actual ' + fmt(s.actual) + ')';
        $('oSupplyHouseAtm').textContent = fmt(s.houseAtm) + ' XP';
        $('oSupplyHouseCash').textContent = fmt(s.houseCash) + ' XP';
        $('oSupplyGame').textContent = fmt(s.gameTotal) + ' XP';
        $('oSupplyMembers').textContent = fmt(s.membersTotal) + ' XP';
        $('oSupplyCirc').textContent = fmt(s.circulating) + ' XP';
        $('oSupplyMargins').textContent = fmt(s.openMargins) + ' XP';
        if (s.warning) { $('oSupplyWarn').textContent = 'Warning: ' + s.warning; $('oSupplyWarn').style.display = 'block'; }
        else { $('oSupplyWarn').style.display = 'none'; }
      } catch (e) { $('oSupplyTotal').textContent = 'Could not load supply.'; }
      const tw = d.todayWithdrawals || { sentCount: 0, sentXp: 0, sentCashXp: 0, sentGameXp: 0, sentUsd: 0, pendingCount: 0 };
      $('oTodaySent').textContent = tw.sentCount;
      $('oTodayXp').textContent = fmt(tw.sentXp) + ' XP';
      $('oTodayCashXp').textContent = fmt(tw.sentCashXp || 0) + ' XP';
      $('oTodayGameXp').textContent = fmt(tw.sentGameXp || 0) + ' XP';
      $('oTodayUsd').textContent = '$' + fmt(tw.sentUsd);
      $('oTodayPend').textContent = tw.pendingCount;
      // PKR -> USDT tracker: today's PKR received (approved purchases),
      // the live P2P rate, and the USDT value of that PKR.
      const todayPkr = d.todayPkrReceived || 0;
      $('oTodayPkr').textContent = fmt(todayPkr) + ' PKR';
      let p2pRate = null;
      try {
        const p2p = await api('/api/p2p-rate');
        p2pRate = p2p.rate || null;
        $('oP2pRate').textContent = p2pRate ? ('Rs ' + fmt(p2pRate) + ' / USDT' + (p2p.stale ? ' (stale)' : '')) : 'Rate unavailable';
      } catch (e) { $('oP2pRate').textContent = 'Rate unavailable'; }
      $('oTodayUsdt').textContent = (p2pRate && todayPkr > 0) ? ('≈ $' + fmt(todayPkr / p2pRate)) : '—';
      if (p2pRate && !$('convRate').value) $('convRate').value = p2pRate;
      try {
        const conv = await api('/api/owner/pkr-usdt', { owner: true });
        $('convList').innerHTML = conv.conversions.length ? '<ul class="list">' + conv.conversions.map((x) =>
          '<li><span>' + esc(x.exchange) + ' • ' + esc(x.reference || '—') + '<br><span class="muted">' + new Date(x.created_at).toLocaleString() + '</span></span><b>' + fmt(x.pkr_amount) + ' PKR → $' + fmt(x.usdt_amount) + ' (Rs ' + fmt(x.rate_pkr_per_usdt) + ')</b></li>').join('') + '</ul>' : '<p class="muted">No conversions recorded yet.</p>';
      } catch (e) { $('convList').innerHTML = '<p class="muted">Could not load conversions.</p>'; }
      // Owner wallets: saved addresses (owner-only) + the destination
      // wallet line under the conversion form. The Bitget network field
      // defaults to BEP20 (BNB Smart Chain) in the HTML; a saved network
      // overrides the default.
      let ownerWallets = {};
      try {
        const w = await api('/api/owner/wallets', { owner: true });
        ownerWallets = w.wallets || {};
        const show = (label, addr, net) => addr
          ? '<div class="kv"><span><b>' + label + '</b>' + (net ? ' • ' + esc(net) : '') + '<br><span class="muted">' + esc(addr) + '</span></span><button class="btn" data-copy-wallet="' + esc(addr) + '">Copy</button></div>'
          : '<div class="kv"><span><b>' + label + '</b></span><span class="muted">Not saved yet</span></div>';
        $('walletSaved').innerHTML = show('Bitget', ownerWallets.bitgetAddress, ownerWallets.bitgetNetwork) + show('Binance', ownerWallets.binanceAddress, ownerWallets.binanceNetwork);
        if (ownerWallets.bitgetAddress) $('walletBitgetAddr').value = ownerWallets.bitgetAddress;
        if (ownerWallets.bitgetNetwork) $('walletBitgetNet').value = ownerWallets.bitgetNetwork;
        if (ownerWallets.binanceAddress) $('walletBinanceAddr').value = ownerWallets.binanceAddress;
        if (ownerWallets.binanceNetwork) $('walletBinanceNet').value = ownerWallets.binanceNetwork;
        const updateConvDest = () => {
          const ex = $('convExchange').value;
          const addr = ex === 'bitget' ? ownerWallets.bitgetAddress : ownerWallets.binanceAddress;
          const net = ex === 'bitget' ? ownerWallets.bitgetNetwork : ownerWallets.binanceNetwork;
          $('convDestWallet').textContent = addr ? ('Destination wallet: ' + addr + (net ? ' (' + net + ')' : '')) : '';
        };
        updateConvDest();
        $('convExchange').addEventListener('change', updateConvDest);
        document.querySelectorAll('[data-copy-wallet]').forEach((el) => el.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(el.dataset.copyWallet); msg('Wallet address copied.'); }
          catch (e) { msg('Copy this address: ' + el.dataset.copyWallet, false); }
        }));
      } catch (e) { $('walletSaved').innerHTML = '<p class="muted">Could not load wallets.</p>'; }
      $('itAccount').innerHTML = '<option value="">Pick an account…</option>' +
        d.accounts.map((a) => '<option value="' + esc(a.email) + '">' + esc(a.name) + ' • ' + esc(a.email) + ' • ' + esc(a.referral_code) + '</option>').join('');
      $('ownerCodes').innerHTML = d.pendingCodes.length ? d.pendingCodes.map((x) => {
        const text = encodeURIComponent('Your Expense verification code is ' + x.code + ' (valid 15 minutes).');
        return '<div class="kv"><span>' + esc(x.name) + ' • ' + esc(x.email) + '<br><span class="muted">' + esc(x.channel) + ' • ' + esc(x.phone || '') + '</span></span>' +
          '<span><b>' + esc(x.code) + '</b> <a target="_blank" rel="noopener" href="https://wa.me/?text=' + text + '">WhatsApp</a> · ' +
          '<a href="sms:?body=' + text + '">SMS</a> · <a href="mailto:' + esc(x.email) + '?subject=Expense%20verification%20code&body=' + text + '">Email</a></span></div>';
      }).join('') : '<p class="muted">No pending codes.</p>';
      $('ownerWithdrawals').innerHTML = d.pendingWithdrawals.length ? d.pendingWithdrawals.map((w) => {
        // The owner pays withdrawals in USDT; show the USDT value of the
        // PKR amount (converted at the live USD rate).
        const wdUsdt = (state.xp && state.xp.usdPkr) ? fmt(w.amount_pkr / state.xp.usdPkr) + ' USDT' : null;
        return '<div class="card" style="box-shadow:none;margin-bottom:10px"><div class="kv"><span><b>' + esc(w.name) + '</b> • Wallet • ' + (w.source === 'game' ? 'Game' : 'Cash') + ' • ' + esc(w.account_number) + '</span><b>' + fmt(w.amount_xp) + ' XP' + (wdUsdt ? ' (' + wdUsdt + ')' : '') + '</b></div>' +
          '<div class="btn-row"><button class="btn gold" data-approve-wd="' + w.id + '">Approve &amp; Send — 1 tap</button>' +
          '<button class="btn red" data-reject="' + w.id + '">Reject</button>' +
          '<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" data-direct="' + w.id + '" style="width:auto"> Direct ATM (15 XP fee)</label></div></div>';
      }).join('') : '<p class="muted">No pending withdrawals.</p>';
      document.querySelectorAll('[data-approve-wd]').forEach((el) => {
        el.addEventListener('click', async () => {
          const direct = document.querySelector('[data-direct="' + el.dataset.approveWd + '"]');
          try {
            const r = await api('/api/owner/approve-withdrawal', { owner: true, method: 'POST', body: { withdrawalId: el.dataset.approveWd, directAtm: !!(direct && direct.checked) } });
            msg('Sent $' + fmt(r.amountUsd) + ' (' + fmt(r.netXp) + ' XP net, fee ' + fmt(r.feeXp) + ' XP) to wallet ' + r.accountNumber + '.');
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
        // USDT purchases (direct or PKR -> USDT self-convert): the receipt
        // is a BscScan transaction hash — link it so the owner can verify
        // the real transfer (and compare it with the expected USDT
        // amount) before approving. The self-convert purchase is shown
        // distinctly from a direct USDT one.
        const methodLabel = p.method === 'usdt' ? 'USDT (BEP20)' : p.method === 'pkr-usdt' ? 'PKR → USDT (self-convert)' : p.method;
        const refHtml = ((p.method === 'usdt' || p.method === 'pkr-usdt') && p.receipt_ref)
          ? '<a href="https://bscscan.com/tx/' + esc(p.receipt_ref) + '" target="_blank" rel="noopener">Verify on BscScan</a>' + (p.amount_usdt ? ' • expected $' + fmt(p.amount_usdt) + ' USDT' : '')
          : esc(p.receipt_ref || '');
        return '<div class="kv"><span><b>' + esc(p.name) + '</b> • ' + fmt(p.amount_xp) + ' XP • ' + esc(methodLabel) + ' • ' + refHtml + '</span>' +
          '<span><button class="btn" data-approve-pur="' + p.id + '">Approve</button> <button class="btn red" data-reject-pur="' + p.id + '">Reject</button></span></div>';
      }).join('') : '<p class="muted">No pending purchases.</p>';
      document.querySelectorAll('[data-approve-pur]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/approve-purchase', { owner: true, method: 'POST', body: { purchaseId: el.dataset.approvePur, approve: true } }); msg('Purchase approved — XP issued.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      document.querySelectorAll('[data-reject-pur]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/approve-purchase', { owner: true, method: 'POST', body: { purchaseId: el.dataset.rejectPur, approve: false } }); msg('Purchase rejected.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      $('ownerAccounts').innerHTML = '<table><tr><th>Name</th><th>Email</th><th>Referral</th><th>ATM</th><th>Cash</th><th>Game</th><th>Status</th><th></th></tr>' +
        d.accounts.map((a) => {
          // The root account (referral code EXP-6CV2E3) stands out in
          // this panel only — a gold ROOT badge + highlighted row. It is
          // never marked anywhere members can see it.
          const isRoot = a.referral_code === 'EXP-6CV2E3';
          return '<tr' + (isRoot ? ' class="root-row"' : '') + '><td>' + esc(a.name) + (isRoot ? ' <span class="badge gold">ROOT</span>' : '') + ' ' + statusBadge(a.statusTag) + '</td><td>' + esc(a.email) + '</td><td>' + esc(a.referral_code) + '</td><td>' + fmt(a.atm_xp) + '</td><td>' + fmt(a.cash_xp) + '</td><td>' + fmt(a.game_xp) + '</td><td>' + esc(a.status) + (a.verified ? ' ✓' : '') + '</td>' +
          '<td><button class="btn ghost" data-view-account="' + a.id + '">View</button> ' +
          '<button class="btn ghost" data-suspend="' + a.id + '">' + (a.status === 'suspended' ? 'Unsuspend' : 'Suspend') + '</button> ' +
          '<button class="btn ghost" data-verify-now="' + esc(a.email) + '">Verify now</button> ' +
          '<button class="btn ghost" data-unblock="' + esc(a.email) + '">Unblock</button>' +
          (isRoot ? '' : ' <button class="btn red" data-delete-account="' + a.id + '">Delete</button>') + '</td></tr>';
        }).join('') + '</table>';
      // Transfer form: From / To pickers use the same account list.
      const trOpts = '<option value="">Pick an account…</option>' +
        d.accounts.map((a) => '<option value="' + esc(a.email) + '">' + esc(a.name) + ' • ' + esc(a.email) + '</option>').join('');
      $('trFrom').innerHTML = trOpts;
      $('trTo').innerHTML = trOpts;
      // Render one member's full account into the detail card (shared by
      // the accounts-list View buttons and the referral-code lookup).
      function showOwnerAccountDetail(v) {
        const a = v.account;
        // The root account (EXP-6CV2E3) shows a gold ROOT badge in this
        // panel-only detail view too — never anywhere members can see it.
        const isRoot = a.referral_code === 'EXP-6CV2E3';
        $('ownerAccountDetail').classList.toggle('root-detail', isRoot);
        $('ownerAccountDetail').innerHTML =
          '<div class="kv"><span>Name</span><b>' + esc(a.name) + (isRoot ? ' <span class="badge gold">ROOT</span>' : '') + '</b></div>' +
          '<div class="kv"><span>Email</span><b>' + esc(a.email) + '</b></div>' +
          '<div class="kv"><span>Phone</span><b>' + esc(a.phone || '—') + '</b></div>' +
          '<div class="kv"><span>Referral code</span><b>' + esc(a.referral_code) + '</b></div>' +
          '<div class="kv"><span>Verified</span><b>' + (a.verified ? 'Yes' : 'No') + '</b></div>' +
          '<div class="kv"><span>Status</span><b>' + esc(a.status) + '</b></div>' +
          '<div class="kv"><span>ATM</span><b>' + fmt(a.atm_xp) + ' XP</b></div>' +
          '<div class="kv"><span>Cash</span><b>' + fmt(a.cash_xp) + ' XP</b></div>' +
          '<div class="kv"><span>Game balance</span><b>' + fmt(a.game_xp) + ' XP</b></div>' +
          '<div class="kv"><span>Verified referrals</span><b>' + v.referrals.verifiedCount + ' of ' + v.referrals.total + '</b></div>' +
          '<h3 style="margin-top:14px">Referred accounts</h3>' +
          (v.referrals.list.length ? '<ul class="list">' + v.referrals.list.map((x) => '<li><span>' + esc(x.name) + '</span><span class="badge ' + (x.verified ? 'green' : 'gold') + '">' + (x.verified ? 'Verified' : 'Pending') + '</span></li>').join('') + '</ul>' : '<p class="muted">No referrals yet.</p>') +
          '<h3 style="margin-top:14px">Open positions</h3>' +
          (v.positions.filter((p) => p.status === 'open').length ? '<ul class="list">' + v.positions.filter((p) => p.status === 'open').map((p) => '<li><span>' + ((p.market || 'xp') === 'btc' ? 'BTC ' : '') + p.direction.toUpperCase() + ' ' + p.leverage + 'x ' + p.margin_mode + ' • ' + fmt(p.margin_xp) + ' XP</span><b>' + ((p.market || 'xp') === 'btc' ? '$' + fmt(p.entry_price_usdt) : fmt(p.entry_price_pkr) + ' PKR') + '</b></li>').join('') + '</ul>' : '<p class="muted">No open positions.</p>') +
          '<h3 style="margin-top:14px">Saved wallet addresses</h3>' +
          (v.payoutAccounts.length ? '<ul class="list">' + v.payoutAccounts.map((w) => '<li><span>' + esc(w.method) + '</span><b>' + esc(w.number) + '</b></li>').join('') + '</ul>' : '<p class="muted">No saved wallet address.</p>') +
          '<h3 style="margin-top:14px">Recent activity</h3>' +
          (v.ledger.length ? '<ul class="list">' + v.ledger.map((x) => '<li><span>' + esc(x.note || x.kind) + '<br><span class="muted">' + new Date(x.created_at).toLocaleString() + '</span></span><b>' + (x.amount >= 0 ? '+' : '') + fmt(x.amount) + ' XP</b></li>').join('') + '</ul>' : '<p class="muted">No activity yet.</p>');
        $('ownerAccountDetailWrap').style.display = 'block';
        $('ownerAccountDetailWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      document.querySelectorAll('[data-view-account]').forEach((el) => el.addEventListener('click', async () => {
        try {
          const v = await api('/api/owner/account/' + el.dataset.viewAccount, { owner: true });
          showOwnerAccountDetail(v);
        } catch (e) { msg(errText(e), false); }
      }));
      // Referral-code lookup: open a member account by entering only
      // their referral code. Lives only inside this panel (behind the
      // owner PIN) — there is no lookup on any public page.
      $('owLookupBtn').addEventListener('click', async () => {
        const code = $('owLookupCode').value.trim();
        if (!code) { msg('Enter a referral code.', false); return; }
        try {
          const v = await api('/api/owner/account-by-code/' + encodeURIComponent(code), { owner: true });
          showOwnerAccountDetail(v);
        } catch (e) { msg(errText(e), false); }
      });
      document.querySelectorAll('[data-suspend]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/suspend', { owner: true, method: 'POST', body: { accountId: el.dataset.suspend, suspend: el.textContent.trim() === 'Suspend' } }); msg('Updated.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      document.querySelectorAll('[data-verify-now]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/verify-now', { owner: true, method: 'POST', body: { email: el.dataset.verifyNow } }); msg('Account verified.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      document.querySelectorAll('[data-unblock]').forEach((el) => el.addEventListener('click', async () => {
        try { await api('/api/owner/unblock', { owner: true, method: 'POST', body: { email: el.dataset.unblock } }); msg('Account unblocked.'); openOwner(); } catch (e) { msg(errText(e), false); }
      }));
      // Delete account: two taps — the first arms the button ("Confirm
      // delete?"), the second really deletes. The root account has no
      // Delete button at all and can never be deleted. Open positions
      // are closed at the current price and the full ATM + Cash + Game
      // balance returns to the house, so the 10,000 supply never moves.
      document.querySelectorAll('[data-delete-account]').forEach((el) => el.addEventListener('click', async () => {
        if (el.dataset.armed !== '1') {
          el.dataset.armed = '1';
          el.textContent = 'Confirm delete?';
          return;
        }
        try {
          const d = await api('/api/owner/delete-account', { owner: true, method: 'POST', body: { accountId: el.dataset.deleteAccount } });
          msg('Deleted ' + d.name + ' (' + d.email + '). ' + fmt(d.totalReturned) + ' XP returned to the house; ' + d.positionsClosed + ' open position(s) closed.');
          openOwner();
        } catch (e) { msg(errText(e), false); }
      }));
      // One email = one account: flag case-insensitive duplicate emails
      // already in the database (legacy variants). The owner picks which
      // extra account to delete with the Delete button above — nothing
      // is ever deleted or merged automatically.
      const dupGroups = {};
      d.accounts.forEach((a) => {
        const key = String(a.email || '').trim().toLowerCase();
        (dupGroups[key] = dupGroups[key] || []).push(a);
      });
      const dups = Object.values(dupGroups).filter((g) => g.length > 1);
      const dupBox = $('ownerDupEmails');
      if (dups.length) {
        dupBox.style.display = 'block';
        dupBox.innerHTML = '<p><b>Duplicate emails — the same email on more than one account:</b></p>' +
          dups.map((g) => '<p>' + g.map((a) => esc(a.name) + ' (' + esc(a.email) + ', ' + esc(a.referral_code) + ')').join(' · ') + '</p>').join('') +
          '<p class="muted">One email = one account. Use the Delete button on the extra account to remove it — nothing is deleted automatically.</p>';
      } else {
        dupBox.style.display = 'none';
        dupBox.innerHTML = '';
      }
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
  $('itAccount').addEventListener('change', () => { $('itEmail').value = $('itAccount').value; });
  $('itBtn').addEventListener('click', async () => {
    try {
      await api('/api/owner/issue-tokens', { owner: true, method: 'POST', body: { email: $('itEmail').value, amount: $('itAmount').value, wallet: $('itWallet').value, note: $('itNote').value } });
      msg('XP issued.');
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- Owner: reset a member PIN (forgotten PIN) ----------
  // The new PIN is never shown back — the field is cleared on success.
  $('rpBtn').addEventListener('click', async () => {
    try {
      await api('/api/owner/reset-pin', { owner: true, method: 'POST', body: { email: $('rpEmail').value, newPin: $('rpPin').value } });
      $('rpPin').value = '';
      msg('PIN reset — login with the new PIN. Withdrawals are locked for 24 hours.');
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- Owner transfer: move XP from any member's ATM to any
  // other account's ATM. Authenticated ONLY by the owner PIN (entered
  // here, verified server-side against the owner PIN) — the member's PIN is
  // never needed and never asked for.
  $('trBtn').addEventListener('click', async () => {
    try {
      const r = await api('/api/owner/transfer', { owner: true, method: 'POST', body: { fromEmail: $('trFrom').value, toEmail: $('trTo').value, amount: $('trAmount').value, pin: $('trPin').value, note: $('trNote').value } });
      $('trPin').value = '';
      msg('Transferred ' + fmt(r.amount) + ' XP from ' + r.fromEmail + ' to ' + r.toEmail + '.');
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });
  $('ownerDetailCloseBtn').addEventListener('click', () => {
    $('ownerAccountDetailWrap').style.display = 'none';
    $('ownerAccountDetail').innerHTML = '';
  });

  // ---------- PKR -> USDT conversion record ----------
  $('convBtn').addEventListener('click', async () => {
    try {
      await api('/api/owner/pkr-usdt', { owner: true, method: 'POST', body: { pkrAmount: $('convPkr').value, usdtAmount: $('convUsdt').value, rate: $('convRate').value, exchange: $('convExchange').value, reference: $('convRef').value } });
      msg('Conversion recorded.');
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- Owner wallets (save) ----------
  $('walletSaveBtn').addEventListener('click', async () => {
    try {
      await api('/api/owner/wallets', { owner: true, method: 'POST', body: { bitgetAddress: $('walletBitgetAddr').value, binanceAddress: $('walletBinanceAddr').value, bitgetNetwork: $('walletBitgetNet').value, binanceNetwork: $('walletBinanceNet').value } });
      msg('Wallets saved.');
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- Profit distribution (preview first, then distribute) ----------
  let profitPreviewKey = null;
  function profitInputsChanged() {
    profitPreviewKey = null;
    $('profitPreview').textContent = '';
    $('profitDistBtn').disabled = true;
  }
  ['profitPct', 'profitBasis', 'profitNote'].forEach((id) => $(id).addEventListener('input', profitInputsChanged));
  $('profitPreviewBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/owner/profit-preview?percentage=' + encodeURIComponent($('profitPct').value) + '&basis=' + encodeURIComponent($('profitBasis').value), { owner: true });
      $('profitPreview').textContent = 'This will pay ' + fmt(d.totalXp) + ' XP to ' + d.count + ' members.';
      profitPreviewKey = $('profitPct').value + '|' + $('profitBasis').value + '|' + $('profitNote').value;
      $('profitDistBtn').disabled = false;
    } catch (e) { msg(errText(e), false); }
  });
  $('profitDistBtn').addEventListener('click', async () => {
    if (!profitPreviewKey) { msg('Show the preview first.', false); return; }
    try {
      const d = await api('/api/owner/distribute-profit', { owner: true, method: 'POST', body: { percentage: $('profitPct').value, basis: $('profitBasis').value, note: $('profitNote').value } });
      msg('Profit distributed: ' + fmt(d.totalXp) + ' XP to ' + d.distributedCount + ' members.');
      profitPreviewKey = null;
      $('profitDistBtn').disabled = true;
      openOwner();
    } catch (e) { msg(errText(e), false); }
  });

  // ---------- boot ----------
  (async function boot() {
    await loadPrices();
    await loadXpCandles();
    await loadLeaderboard();
    startHeroAnim();
    if (state.token) {
      try {
        const d = await api('/api/me');
        setLoggedIn(d.account);
        // Returning user with a valid token: land on the account
        // dashboard too, like a fresh login. (Fresh logged-out visitors
        // still get the register-first landing — untouched.)
        show('account');
        loadNotifCount();
      } catch (e) { setLoggedOut(); }
    }
    setInterval(loadPrices, 5 * 60 * 1000);
  })();
})();
