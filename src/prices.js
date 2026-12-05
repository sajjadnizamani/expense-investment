// Live prices with a database-backed cache, so the values survive the
// Render free tier sleeping and Supabase pausing.
//   XP price: 1 XP = 1 yuan (live CNY->PKR rate) + Rs. 25
//   Gold:     live USD per troy ounce -> XP per gram
// Sources (all free, no key): open.er-api.com (FX), api.gold-api.com (gold).
// If a source is unreachable the last cached value is used and flagged stale.
const XP_RS_ADDON = 25;
const OZ_GRAMS = 31.1035;
const CNY_URL = 'https://open.er-api.com/v6/latest/CNY';
const USD_URL = 'https://open.er-api.com/v6/latest/USD';
const GOLD_URLS = [
  'https://api.gold-api.com/price/XAU',
  'https://api.metals.live/v1/spot/gold',
];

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

// 1 XP in PKR. Returns { xpPkr, cnyPkr, stale, updatedAt, error? }
async function getXpPrice(pool) {
  const cached = await getCached(pool, 'xp', 3600);
  if (cached && cached.ageSec < 3600) {
    return { ...cached.value, stale: false, updatedAt: cached.updatedAt };
  }
  try {
    const data = await fetchJson(CNY_URL);
    const cnyPkr = data && data.rates && data.rates.PKR;
    if (!cnyPkr || cnyPkr <= 0) throw new Error('No PKR rate in CNY feed');
    const value = { xpPkr: round2(cnyPkr + XP_RS_ADDON), cnyPkr: round2(cnyPkr) };
    await setCached(pool, 'xp', value);
    return { ...value, stale: false, updatedAt: new Date().toISOString() };
  } catch (e) {
    if (cached) return { ...cached.value, stale: true, updatedAt: cached.updatedAt, error: String(e.message || e) };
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

// Live gold spot in USD per troy ounce. Tries each source in order.
async function getGoldSpot(pool) {
  const cached = await getCached(pool, 'gold', 900);
  if (cached && cached.ageSec < 900) {
    return { ...cached.value, stale: false, updatedAt: cached.updatedAt };
  }
  let lastErr = null;
  for (const url of GOLD_URLS) {
    try {
      const data = await fetchJson(url);
      let price = null;
      if (data && typeof data.price === 'number') price = data.price; // gold-api.com
      else if (data && typeof data.gold === 'number') price = data.gold; // metals.live
      else if (Array.isArray(data) && data[0] && typeof data[0].price === 'number') price = data[0].price;
      if (!price || price <= 0) throw new Error('No gold price in feed');
      const value = { usdPerOz: round2(price), source: url };
      await setCached(pool, 'gold', value);
      // Keep a history row for candles (at most one row per 10 minutes).
      const last = await pool.query('SELECT fetched_at FROM gold_prices ORDER BY fetched_at DESC LIMIT 1');
      const lastAt = last.rows.length ? new Date(last.rows[0].fetched_at).getTime() : 0;
      if (Date.now() - lastAt > 10 * 60 * 1000) {
        await pool.query('INSERT INTO gold_prices (price_usd_per_oz, source) VALUES ($1, $2)', [value.usdPerOz, url]);
      }
      return { ...value, stale: false, updatedAt: new Date().toISOString() };
    } catch (e) {
      lastErr = e;
    }
  }
  if (cached) return { ...cached.value, stale: true, updatedAt: cached.updatedAt, error: String(lastErr && lastErr.message || lastErr) };
  return { usdPerOz: null, stale: true, updatedAt: null, error: String(lastErr && lastErr.message || lastErr) };
}

// Full gold market: spot, XP per gram, and candles built from real sampled
// spot prices stored in gold_prices (history grows as the server samples).
async function getGoldMarket(pool) {
  const [xp, usdPkr, spot] = await Promise.all([
    getXpPrice(pool),
    getUsdPkr(pool),
    getGoldSpot(pool),
  ]);
  let xpPerGram = null;
  if (spot.usdPerOz && usdPkr && xp.xpPkr) {
    xpPerGram = round2((spot.usdPerOz / OZ_GRAMS) * usdPkr / xp.xpPkr);
  }
  // Candles: bucket the stored spot history into 15-minute OHLC buckets.
  const hist = await pool.query(
    'SELECT price_usd_per_oz, fetched_at FROM gold_prices ORDER BY fetched_at ASC LIMIT 500'
  );
  const buckets = new Map();
  for (const row of hist.rows) {
    const t = new Date(row.fetched_at).getTime();
    const key = Math.floor(t / (15 * 60 * 1000));
    const p = parseFloat(row.price_usd_per_oz);
    if (!buckets.has(key)) buckets.set(key, { t: key * 15 * 60 * 1000, o: p, h: p, l: p, c: p });
    const b = buckets.get(key);
    b.h = Math.max(b.h, p);
    b.l = Math.min(b.l, p);
    b.c = p;
  }
  const candles = [...buckets.values()].sort((a, b) => a.t - b.t).slice(-96);
  return {
    usdPerOz: spot.usdPerOz,
    usdPkr,
    xpPkr: xp.xpPkr,
    xpPerGram,
    stale: !!(xp.stale || spot.stale || usdPkr === null),
    priceStale: !!spot.stale,
    xpStale: !!xp.stale,
    candles,
    historyGrowing: candles.length < 4,
    updatedAt: spot.updatedAt,
  };
}

module.exports = { getXpPrice, getUsdPkr, getGoldSpot, getGoldMarket, round2, XP_RS_ADDON };
