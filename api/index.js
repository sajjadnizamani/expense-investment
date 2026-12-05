// Vercel serverless entry point.
// Reuses the exact same Express app as server.js (src/appFactory.js) — no business
// logic lives here. The pool and schema are initialised once per container
// (module-level promise) and reused across warm invocations, so a cold start
// pays one schema check and later requests are fast.
// Sessions, price cache, blocks and audit data all live in Postgres, so
// nothing is lost when Vercel freezes or recycles a container.
const { getPool, runSchema } = require('../src/db');
const { createApp } = require('../src/appFactory');

let appPromise = null;

function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const pool = getPool(); // throws if DATABASE_URL is not set
      await runSchema(); // idempotent (IF NOT EXISTS); no-op after first run
      return createApp(pool);
    })();
    // If boot fails, allow a later invocation to retry instead of caching
    // a rejected promise forever.
    appPromise.catch(() => { appPromise = null; });
  }
  return appPromise;
}

module.exports = async (req, res) => {
  const app = await getApp();
  app(req, res);
};
