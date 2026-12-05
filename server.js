// Expense investment app — server entry point.
// Loads .env (local dev only; on Render, use the Environment tab), applies
// the database schema, then listens on PORT (Render sets it).
const fs = require('fs');
const path = require('path');

// Minimal .env loader (no dependency). Lines: KEY=value. Existing env wins.
(function loadDotEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
})();

const { getPool, runSchema } = require('./src/db');
const { createApp } = require('./src/appFactory');

async function main() {
  const pool = getPool();
  await runSchema();
  console.log('Database schema OK.');
  const app = createApp(pool);
  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.log('Expense app listening on port ' + port);
    if (!process.env.ADMIN_PIN) {
      console.log('WARNING: ADMIN_PIN is not set — owner login will be refused until it is set in the environment.');
    }
  });
}

main().catch((e) => {
  console.error('Fatal startup error:', e.message);
  process.exit(1);
});
