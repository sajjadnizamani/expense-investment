// Express app factory. createApp(pool) builds the app without listening,
// so tests can import it and run it on an ephemeral port.
const express = require('express');
const path = require('path');
const memberRoutes = require('./routes');
const ownerRoutes = require('./adminRoutes');

function createApp(pool) {
  const app = express();
  app.set('trust proxy', 1); // Render terminates TLS and sets X-Forwarded-For
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  // Tiny in-memory rate limiter (per IP, API only). Keeps brute-force PIN
  // attempts expensive without any extra dependency. Disabled for the
  // in-memory test database (PG_MEM=1): the smoke test legitimately makes
  // far more than 120 API calls in under a minute.
  const hits = new Map();
  app.use('/api', (req, res, next) => {
    if (process.env.PG_MEM === '1') return next();
    const now = Date.now();
    const key = req.ip || 'unknown';
    const rec = hits.get(key) || { count: 0, reset: now + 60 * 1000 };
    if (now > rec.reset) {
      rec.count = 0;
      rec.reset = now + 60 * 1000;
    }
    rec.count += 1;
    hits.set(key, rec);
    if (rec.count > 120) return res.status(429).json({ ok: false, error: 'rate_limited' });
    next();
  });

  app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));
  app.use('/api', memberRoutes());
  app.use('/api/owner', ownerRoutes());

  // Static frontend (single-page app).
  // No-store for the HTML document and the app's own JS/CSS: the live
  // site used to serve `public, max-age=0, must-revalidate` and the edge
  // still served a cached copy (X-Vercel-Cache: HIT, Age 2121s) — the
  // owner saw an old page under My Account on his phone after a deploy.
  // no-store means no edge cache and no phone cache can hold a stale
  // copy; every load is fresh. API responses are untouched (they carry
  // no cache headers and are never stored).
  const NO_STORE = (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  };
  app.use(express.static(path.join(__dirname, '..', 'public'), {
    setHeaders: (res, filePath) => {
      if (/(^|\/)(index\.html|app\.js|styles\.css)$/.test(filePath)) NO_STORE(res);
    },
  }));
  app.get('/', (req, res) => {
    NO_STORE(res);
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });
  app.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('unhandled error', err && err.message);
    res.status(500).json({ ok: false, error: 'server_error' });
  });
  return app;
}

module.exports = { createApp };
