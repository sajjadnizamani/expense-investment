// Live prices with a database-backed cache, so the values survive the
// hosting free tier sleeping and the database pausing.
//   XP price: 1 XP = 5 Saudi Riyal (live rate from open.er-api.com,
//   SAR base). The formula lives only in this comment and the docs —
//   it is never shown on the site itself, and the words "Saudi Riyal"
//   / "SAR" / "riyal" never appear in any user-visible text.
//   xpUsd = 5 x rates.USD, xpEur = 5 x rates.EUR,
//   xpPkr (internal only) = 5 x rates.PKR.
//   USD/PKR: live rate, used for the dollar value of withdrawals and XP.
// Sources (all free, no key): open.er-api.com (FX), api.binance.com /
// data-api.binance.vision (BTC + Gold klines, BTC ticker),
// api.coingecko.com (BTC fallback), api.gold-api.com (gold fallback).
// If a source is unreachable the last cached value is used and flagged stale.
//
// XP price candles: the XP price is sampled into xp_prices (at most one
// row per 10 minutes) whenever it is read, and getXpCandles buckets those
// real samples per timeframe. Candles are never fabricated — if history is
// thin, only what exists is returned.
const SAR_URL = 'https://open.er-api.com/v6/latest/SAR';
const USD_URL = 'https://open.er-api.com/v6/latest/USD';

async function fetchJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Expense-App/1.0' } });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function getCached(pool, key, maxAgeSec) {
  const r = await pool.query(
    'SELECT value_json, updated_at FROM price_cache WHERE key = $1',
    [key]
  );
  if (!r.rows.length) return null;
  const ageSec = (Date.now() - new Date(r.rows[0].updated_at).getTime()) / 1000;
  return { value: r.rows[0].value_json, ageSec, updatedAt: r.rows[0].updated_at };
}

async function setCached(pool, key, value) {
  await pool.query(
    `INSERT INTO price_cache (key, value_json, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round4(n) {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function round8(n) {
  return Math.round((n + Number.EPSILON) * 100000000) / 100000000;
}

// 1 XP in BTC, from the USD value and the live BTC price.
// Returns the 8-decimal value, or null when the BTC price is unknown —
// never a fabricated number; the frontend shows "—" for BTC then.
function xpBtcValue(xpUsdt, btcUsd) {
  if (!xpUsdt || xpUsdt <= 0 || !btcUsd || btcUsd <= 0) return null;
  return round8(xpUsdt / btcUsd);
}

// Record an XP price sample (at most one row per 10 minutes) so the
// terminal chart has real history. Never throws — sampling must not break
// a price read.
async function sampleXpPrice(pool, xpPkr) {
  if (!xpPkr) return;
  try {
    const last = await pool.query('SELECT sampled_at FROM xp_prices ORDER BY sampled_at DESC LIMIT 1');
    const lastAt = last.rows.length ? new Date(last.rows[0].sampled_at).getTime() : 0;
    if (Date.now() - lastAt > 10 * 60 * 1000) {
      await pool.query('INSERT INTO xp_prices (price_pkr) VALUES ($1)', [xpPkr]);
    }
  } catch (e) {
    console.error('xp sample failed', e && e.message);
  }
}

// Pure rate math (unit-testable): 1 XP = 5 Saudi Riyal, from an
// open.er-api.com SAR-base rates object. Returns
// { xpPkr, xpUsdt, xpEur } or all-null when a rate is missing — never
// a fabricated number.
function xpValuesFromRates(rates) {
  const usd = parseFloat(rates && rates.USD);
  const eur = parseFloat(rates && rates.EUR);
  const pkr = parseFloat(rates && rates.PKR);
  if (!usd || usd <= 0 || !eur || eur <= 0 || !pkr || pkr <= 0) {
    return { xpPkr: null, xpUsdt: null, xpEur: null };
  }
  return { xpPkr: round2(5 * pkr), xpUsdt: round4(5 * usd), xpEur: round4(5 * eur) };
}

// 1 XP in USD, EUR and PKR (internal). Returns
// { xpPkr, xpUsdt, xpEur, stale, updatedAt, error? }.
// 1 XP = 5 Saudi Riyal, from the open.er-api.com SAR feed:
// xpUsd = 5 x rates.USD, xpEur = 5 x rates.EUR,
// xpPkr = 5 x rates.PKR (internal only — the site displays EUR/USDT/BTC).
async function getXpPrice(pool) {
  const cached = await getCached(pool, 'xp', 3600);
  // Shape migration (2026-12-06): rows cached before the formula change
  // carry { xpPkr, cnyPkr } and no xpUsdt/xpEur. A fresh old-shape row
  // must NOT be served as-is (the frontend would show "—" for the
  // price) — fall through to a live fetch, which overwrites the row
  // with the new shape.
  const freshNewShape = cached && cached.ageSec < 3600 && cached.value.xpUsdt && cached.value.xpEur;
  if (freshNewShape) {
    await sampleXpPrice(pool, cached.value.xpPkr);
    return { ...cached.value, stale: false, updatedAt: cached.updatedAt };
  }
  try {
    const data = await fetchJson(SAR_URL);
    const value = xpValuesFromRates(data && data.rates);
    if (!value.xpPkr) throw new Error('Missing rates in SAR feed');
    await setCached(pool, 'xp', value);
    await sampleXpPrice(pool, value.xpPkr);
    return { ...value, stale: false, updatedAt: new Date().toISOString() };
  } catch (e) {
    if (cached) {
      await sampleXpPrice(pool, cached.value.xpPkr);
      return { ...cached.value, stale: true, updatedAt: cached.updatedAt, error: String(e.message || e) };
    }
    return { xpPkr: null, xpUsdt: null, xpEur: null, stale: true, updatedAt: null, error: String(e.message || e) };
  }
}

async function getUsdPkr(pool) {
  const cached = await getCached(pool, 'usdpkr', 3600);
  if (cached && cached.ageSec < 3600) return cached.value.usdPkr;
  try {
    const data = await fetchJson(USD_URL);
    const usdPkr = data && data.rates && data.rates.PKR;
    if (!usdPkr || usdPkr <= 0) throw new Error('No PKR rate in USD feed');
    await setCached(pool, 'usdpkr', { usdPkr: round2(usdPkr) });
    return round2(usdPkr);
  } catch (e) {
    if (cached) return cached.value.usdPkr;
    return null;
  }
}

// XP price candles from real sampled prices.
// tf = '15m' | '1h' | '1d'. Returns { tf, candles, historyGrowing }.
// Each candle is plain OHLC { t, o, h, l, c } — never fabricated.
const TF_MINUTES = { '15m': 15, '1h': 60, '1d': 1440 };
async function getXpCandles(pool, tf) {
  const tfKey = TF_MINUTES[tf] ? tf : '15m';
  const bucketMs = TF_MINUTES[tfKey] * 60 * 1000;
  const hist = await pool.query(
    'SELECT price_pkr, sampled_at FROM xp_prices ORDER BY sampled_at ASC LIMIT 2000'
  );
  const buckets = new Map();
  for (const row of hist.rows) {
    const t = new Date(row.sampled_at).getTime();
    const key = Math.floor(t / bucketMs);
    const p = parseFloat(row.price_pkr);
    if (!buckets.has(key)) buckets.set(key, { t: key * bucketMs, o: p, h: p, l: p, c: p });
    const b = buckets.get(key);
    b.h = Math.max(b.h, p);
    b.l = Math.min(b.l, p);
    b.c = p;
  }
  const candles = [...buckets.values()].sort((a, b) => a.t - b.t).slice(-96);
  return { tf: tfKey, candles, historyGrowing: candles.length < 4 };
}

// 24h market stats for XP, from the real sampled prices only.
// High / low / change% over the last 24 hours. When fewer than 24h of
// samples exist, the stats are computed from whatever history exists and
// the response says so honestly: xp24hSince = the first sample used,
// xp24hFull = false. No samples at all -> all stats null. Never
// fabricated. The newest 300 samples cover 24h at the 10-minute
// sampling rate (144 rows) with margin.
async function getXp24hStats(pool) {
  const empty = { xp24hHigh: null, xp24hLow: null, xp24hChangePct: null, xp24hSince: null, xp24hSamples: 0, xp24hFull: false };
  let rows;
  try {
    const r = await pool.query('SELECT price_pkr, sampled_at FROM xp_prices ORDER BY sampled_at DESC LIMIT 300');
    rows = r.rows;
  } catch (e) {
    console.error('xp 24h stats failed', e && e.message);
    return empty;
  }
  if (!rows.length) return empty;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const inWindow = rows.filter((x) => new Date(x.sampled_at).getTime() >= cutoff).reverse();
  if (!inWindow.length) return empty;
  const prices = inWindow.map((x) => parseFloat(x.price_pkr));
  const first = prices[0];
  const last = prices[prices.length - 1];
  const firstAt = new Date(inWindow[0].sampled_at);
  return {
    xp24hHigh: round2(Math.max(...prices)),
    xp24hLow: round2(Math.min(...prices)),
    xp24hChangePct: first > 0 ? round2(((last - first) / first) * 100) : null,
    xp24hSince: firstAt.toISOString(),
    xp24hSamples: inWindow.length,
    xp24hFull: Date.now() - firstAt.getTime() >= 23 * 60 * 60 * 1000,
  };
}

async function fetchJsonPost(url, body, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Expense-App/1.0' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// Live Binance P2P USDT/PKR best BUY rate. The P2P search endpoint is
// public — no API key is needed. This is the rate the owner uses when he
// converts member PKR to USDT himself on Binance/Bitget P2P (there is no
// automatic route: Binance has no official P2P buy API and Bitget's P2P
// API is for verified merchants only). Cached 5 minutes. Never throws:
// on any failure it returns the last cached value flagged stale, or
// rate null. The site never crashes because this fetch failed.
const P2P_URL = 'https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search';
const P2P_TTL_SEC = 300;
async function getP2pRate(pool) {
  const cached = await getCached(pool, 'p2p', P2P_TTL_SEC);
  if (cached && cached.ageSec < P2P_TTL_SEC) {
    return { rate: cached.value.rate, stale: false, updatedAt: cached.updatedAt };
  }
  try {
    const data = await fetchJsonPost(P2P_URL, {
      page: 1, rows: 10, payTypes: [], asset: 'USDT', fiat: 'PKR',
      tradeType: 'BUY', publisherType: null,
    });
    const ads = (data && data.data) || [];
    const prices = ads
      .map((a) => parseFloat(a && a.adv && a.adv.price))
      .filter((p) => Number.isFinite(p) && p > 0);
    if (!prices.length) throw new Error('No P2P ads returned');
    const rate = round2(Math.min(...prices));
    await setCached(pool, 'p2p', { rate });
    return { rate, stale: false, updatedAt: new Date().toISOString() };
  } catch (e) {
    if (cached) {
      return { rate: cached.value.rate, stale: true, updatedAt: cached.updatedAt, error: String(e.message || e) };
    }
    return { rate: null, stale: true, updatedAt: null, error: String(e.message || e) };
  }
}

// Live BTC price in USD. Primary: Binance public ticker (no key).
// Fallback: CoinGecko simple price (no key). Cached 60 seconds.
// Never throws: on any failure it returns the last cached value
// flagged stale, or btcUsd null — the XP price in BTC is then shown
// as "—", never a fabricated number.
const BTC_TICKER_URL = 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT';
const BTC_CG_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd';
const BTC_TTL_SEC = 60;
async function getBtcUsd(pool) {
  const cached = await getCached(pool, 'btcusd', BTC_TTL_SEC);
  if (cached && cached.ageSec < BTC_TTL_SEC) {
    return { btcUsd: cached.value.btcUsd, stale: false, updatedAt: cached.updatedAt };
  }
  try {
    let price = null;
    try {
      const t = await fetchJson(BTC_TICKER_URL);
      price = parseFloat(t && t.price);
    } catch (e) { /* fall through to CoinGecko */ }
    if (!price || price <= 0) {
      const cg = await fetchJson(BTC_CG_URL);
      price = parseFloat(cg && cg.bitcoin && cg.bitcoin.usd);
    }
    if (!price || price <= 0) throw new Error('No BTC price from Binance or CoinGecko');
    const value = { btcUsd: round2(price) };
    await setCached(pool, 'btcusd', value);
    return { ...value, stale: false, updatedAt: new Date().toISOString() };
  } catch (e) {
    if (cached) {
      return { btcUsd: cached.value.btcUsd, stale: true, updatedAt: cached.updatedAt, error: String(e.message || e) };
    }
    return { btcUsd: null, stale: true, updatedAt: null, error: String(e.message || e) };
  }
}

// Live Gold price in USD (1 oz, PAX Gold — tracks gold). Primary:
// Binance public ticker (no key). Fallback: CoinGecko simple price
// (pax-gold, no key). Cached 60 seconds. Never throws: on any failure
// it returns the last cached value flagged stale, or goldUsd null —
// the terminal then shows "—", never a fabricated number.
const GOLD_TICKER_URL = 'https://api.binance.com/api/v3/ticker/price?symbol=PAXGUSDT';
const GOLD_CG_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=pax-gold&vs_currencies=usd';
const GOLD_TTL_SEC = 60;
async function getGoldUsd(pool) {
  const cached = await getCached(pool, 'goldusd', GOLD_TTL_SEC);
  if (cached && cached.ageSec < GOLD_TTL_SEC) {
    return { goldUsd: cached.value.goldUsd, stale: false, updatedAt: cached.updatedAt };
  }
  try {
    let price = null;
    try {
      const t = await fetchJson(GOLD_TICKER_URL);
      price = parseFloat(t && t.price);
    } catch (e) { /* fall through to CoinGecko */ }
    if (!price || price <= 0) {
      const cg = await fetchJson(GOLD_CG_URL);
      price = parseFloat(cg && cg['pax-gold'] && cg['pax-gold'].usd);
    }
    if (!price || price <= 0) throw new Error('No Gold price from Binance or CoinGecko');
    const value = { goldUsd: round2(price) };
    await setCached(pool, 'goldusd', value);
    return { ...value, stale: false, updatedAt: new Date().toISOString() };
  } catch (e) {
    if (cached) {
      return { goldUsd: cached.value.goldUsd, stale: true, updatedAt: cached.updatedAt, error: String(e.message || e) };
    }
    return { goldUsd: null, stale: true, updatedAt: null, error: String(e.message || e) };
  }
}

// Live BTC / Gold market candles for the landing-page trading scene.
// Real Binance klines only (15m, last 100) — never fabricated.
// symbol = 'BTCUSDT' (Bitcoin) or 'PAXGUSDT' (PAX Gold, tracks gold).
// Primary: api.binance.com. Fallback: data-api.binance.vision, the
// public market-data endpoint (same real Binance data, reachable from
// restricted locations). Cached 60 seconds, DB-backed. Never throws:
// on any failure the last cached candles are returned flagged stale,
// or an empty list. The frontend keeps showing the last good candles.
const KLINES_URLS = [
  'https://api.binance.com/api/v3/klines?symbol=%SYM%&interval=15m&limit=100',
  'https://data-api.binance.vision/api/v3/klines?symbol=%SYM%&interval=15m&limit=100',
];
const KLINES_TTL_SEC = 60;
function parseKlines(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const k of raw) {
    if (!Array.isArray(k) || k.length < 6) continue;
    const t = Number(k[0]);
    const o = parseFloat(k[1]);
    const h = parseFloat(k[2]);
    const l = parseFloat(k[3]);
    const c = parseFloat(k[4]);
    const v = parseFloat(k[5]);
    if (!Number.isFinite(t) || ![o, h, l, c, v].every(Number.isFinite)) continue;
    out.push({ t, o: round4(o), h: round4(h), l: round4(l), c: round4(c), v: round4(v) });
  }
  return out;
}
async function getMarketCandles(pool, symbol) {
  const key = 'klines-' + symbol;
  const cached = await getCached(pool, key, KLINES_TTL_SEC);
  if (cached && cached.ageSec < KLINES_TTL_SEC) {
    return { ok: true, symbol, mode: 'candles', candles: cached.value.candles || [], stale: false, updatedAt: cached.updatedAt };
  }
  let lastErr = null;
  for (const tpl of KLINES_URLS) {
    try {
      const raw = await fetchJson(tpl.replace('%SYM%', symbol));
      const candles = parseKlines(raw);
      if (!candles.length) throw new Error('No klines returned');
      await setCached(pool, key, { candles });
      return { ok: true, symbol, mode: 'candles', candles, stale: false, updatedAt: new Date().toISOString() };
    } catch (e) { lastErr = e; }
  }
  if (cached) {
    return { ok: true, symbol, mode: 'candles', candles: cached.value.candles || [], stale: true, updatedAt: cached.updatedAt, error: String(lastErr && lastErr.message || lastErr) };
  }
  return { ok: true, symbol, mode: 'candles', candles: [], stale: true, updatedAt: null, error: String(lastErr && lastErr.message || lastErr) };
}

// Gold line fallback: when PAXG klines are unavailable AND no cached
// candles exist, gold is drawn as a live line from sampled gold prices.
// Source: gold-api.com XAU/USD (free, no key). The server samples the
// price into the DB cache (at most one sample per 5 minutes, last 96
// kept) so the line grows from real samples only — never fabricated.
const GOLD_URL = 'https://api.gold-api.com/price/XAU';
const GOLD_LINE_TTL_SEC = 300;
async function getGoldLine(pool) {
  const cached = await getCached(pool, 'gold-line', 24 * 3600);
  let prices = (cached && Array.isArray(cached.value.prices)) ? cached.value.prices.slice(-96) : [];
  let price = prices.length ? prices[prices.length - 1].p : null;
  let stale = false;
  let updatedAt = cached ? cached.updatedAt : null;
  try {
    const d = await fetchJson(GOLD_URL);
    const p = parseFloat(d && d.price);
    if (!p || p <= 0) throw new Error('No gold price in feed');
    price = round2(p);
    const lastT = prices.length ? prices[prices.length - 1].t : 0;
    if (Date.now() - lastT > 5 * 60 * 1000) {
      prices.push({ t: Date.now(), p: price });
      prices = prices.slice(-96);
    }
    await setCached(pool, 'gold-line', { prices });
    stale = false;
    updatedAt = new Date().toISOString();
  } catch (e) {
    stale = true;
    if (!prices.length) return { ok: true, symbol: 'PAXGUSDT', mode: 'line', prices: [], price: null, stale: true, updatedAt: null, error: String(e.message || e) };
  }
  return { ok: true, symbol: 'PAXGUSDT', mode: 'line', prices, price, stale, updatedAt };
}

module.exports = { getXpPrice, getUsdPkr, getXpCandles, getXp24hStats, getP2pRate, getBtcUsd, getGoldUsd, getMarketCandles, getGoldLine, parseKlines, xpBtcValue, xpValuesFromRates, round2, round4, round8 };
