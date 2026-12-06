// Live prices with a database-backed cache, so the values survive the
// hosting free tier sleeping and the database pausing.
//   XP price: 1 XP in PKR (live CNY->PKR rate + Rs. 25 — formula lives only
//   in this comment and the docs, never on the site itself).
//   USD/PKR: live rate, used for the dollar value of withdrawals and XP.
// Sources (all free, no key): open.er-api.com (FX).
// If a source is unreachable the last cached value is used and flagged stale.
//
// XP price candles: the XP price is sampled into xp_prices (at most one
// row per 10 minutes) whenever it is read, and getXpCandles buckets those
// real samples per timeframe. Candles are never fabricated — if history is
// thin, only what exists is returned.
const XP_RS_ADDON = 25;
const OZ_GRAMS = 31.1035; // troy ounce in grams (kept for the one-time gold conversion)
const CNY_URL = 'https://open.er-api.com/v6/latest/CNY';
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

// 1 XP in PKR. Returns { xpPkr, cnyPkr, stale, updatedAt, error? }
async function getXpPrice(pool) {
  const cached = await getCached(pool, 'xp', 3600);
  if (cached && cached.ageSec < 3600) {
    await sampleXpPrice(pool, cached.value.xpPkr);
    return { ...cached.value, stale: false, updatedAt: cached.updatedAt };
  }
  try {
    const data = await fetchJson(CNY_URL);
    const cnyPkr = data && data.rates && data.rates.PKR;
    if (!cnyPkr || cnyPkr <= 0) throw new Error('No PKR rate in CNY feed');
    const value = { xpPkr: round2(cnyPkr + XP_RS_ADDON), cnyPkr: round2(cnyPkr) };
    await setCached(pool, 'xp', value);
    await sampleXpPrice(pool, value.xpPkr);
    return { ...value, stale: false, updatedAt: new Date().toISOString() };
  } catch (e) {
    if (cached) {
      await sampleXpPrice(pool, cached.value.xpPkr);
      return { ...cached.value, stale: true, updatedAt: cached.updatedAt, error: String(e.message || e) };
    }
    return { xpPkr: null, cnyPkr: null, stale: true, updatedAt: null, error: String(e.message || e) };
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
// Each candle also carries n = how many live prices were sampled in
// that bucket (a real activity count — the hero chart draws it as the
// lower bars; it is NOT trade volume, and it is never labelled as such).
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
    if (!buckets.has(key)) buckets.set(key, { t: key * bucketMs, o: p, h: p, l: p, c: p, n: 0 });
    const b = buckets.get(key);
    b.h = Math.max(b.h, p);
    b.l = Math.min(b.l, p);
    b.c = p;
    b.n += 1;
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

module.exports = { getXpPrice, getUsdPkr, getXpCandles, getXp24hStats, getP2pRate, round2, XP_RS_ADDON, OZ_GRAMS };
