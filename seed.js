// Local / first-deploy helper: create the ROOT account directly in the DB.
// The root account is Sajjad Nizamani, referral code EXP-6CV2E3.
// Usage:
//   node seed.js --name "Sajjad Nizamani" --email you@example.com --phone 03XXXXXXXXX --pin 1234
//   node seed.js --email you@example.com --pin 1234        (name defaults to Sajjad Nizamani)
// The referral code can be overridden with ROOT_REFERRAL_CODE (default EXP-6CV2E3).
// In production you can do the same thing from the hidden owner panel
// (Create Account) instead of running this script.
const { getPool, runSchema } = require('./src/db');
const auth = require('./src/auth');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

async function main() {
  const name = arg('name', 'Sajjad Nizamani');
  const email = String(arg('email', '')).trim().toLowerCase();
  const phone = arg('phone', '');
  const pin = arg('pin', '');
  const referralCode = (process.env.ROOT_REFERRAL_CODE || 'EXP-6CV2E3').trim().toUpperCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error('Usage: node seed.js --email you@example.com --pin 1234 [--name "Sajjad Nizamani"] [--phone 03XXXXXXXXX]');
    process.exit(1);
  }
  if (!/^\d{4,8}$/.test(pin)) {
    console.error('PIN must be 4-8 digits.');
    process.exit(1);
  }
  const pool = getPool();
  await runSchema();
  const exists = await pool.query('SELECT id FROM accounts WHERE email = $1 OR referral_code = $2', [email, referralCode]);
  if (exists.rows.length) {
    console.log('An account with that email or referral code already exists. Nothing created.');
    process.exit(0);
  }
  const pinHash = await auth.hashPin(pin);
  const ins = await pool.query(
    `INSERT INTO accounts (name, email, phone, pin_hash, referral_code, verified, verified_at)
     VALUES ($1,$2,$3,$4,$5,TRUE,now()) RETURNING id`,
    [name, email, phone, pinHash, referralCode]
  );
  console.log('Root account created: id=' + ins.rows[0].id + ' referralCode=' + referralCode);
  process.exit(0);
}

main().catch((e) => {
  console.error('Seed failed:', e.message);
  process.exit(1);
});
