-- Expense investment app — PostgreSQL schema
-- Run once against the database (Supabase SQL Editor, or psql).
-- Safe to re-run: every statement is IF NOT EXISTS / OR REPLACE style.
-- Money is stored as NUMERIC(18,2) XP. No secrets are stored here.

CREATE TABLE IF NOT EXISTS accounts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL DEFAULT '',
  pin_hash TEXT NOT NULL,
  referral_code TEXT NOT NULL UNIQUE,
  referred_by_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active', -- active | suspended | ended | blocked
  atm_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  cash_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  game_xp NUMERIC(18,2) NOT NULL DEFAULT 0, -- Game balance (2026-12-06):
  -- XP the member moved from ATM to play with. Games (Lucky Wheel, Code
  -- Breaker) and trades draw their stake/margin from here ONLY, never
  -- directly from ATM; winnings and trade proceeds return here. Part of
  -- the fixed 10,000 supply (ATM + Cash + Game + open margins).
  gold_grams NUMERIC(18,4) NOT NULL DEFAULT 0, -- legacy gold holdings (converted to XP by the one-time migration in db.js; 0 for new accounts)
  fee_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
  failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  last_ip TEXT NOT NULL DEFAULT '',
  milestone_reached BOOLEAN NOT NULL DEFAULT FALSE,
  pin_changed_at TIMESTAMPTZ, -- NULL = PIN never changed; withdrawals are locked for 24h after a change
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ
);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS pin_changed_at TIMESTAMPTZ;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS game_xp NUMERIC(18,2) NOT NULL DEFAULT 0;
-- Anti-phishing code (2026-12-06): a short phrase the member sets (My
-- Account, PIN-verified). Every OTP email the site sends shows this
-- phrase, so the member can tell a real email from a fake one. NULL =
-- not set yet. Plain text by design — it is a display phrase, not a
-- credential (same as the big exchanges' anti-phishing codes).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS anti_phishing_code TEXT;
CREATE INDEX IF NOT EXISTS idx_accounts_referred_by ON accounts(referred_by_id);
CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts(status);

CREATE TABLE IF NOT EXISTS verification_codes (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'sms', -- sms | whatsapp | email
  purpose TEXT NOT NULL DEFAULT 'register', -- register | withdrawal
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_codes_account ON verification_codes(account_id, used, expires_at);

-- Saved wallet addresses for withdrawals (USDT / dollar wallet only).
-- Saving one requires the member PIN (server-side check) — that PIN
-- check IS the ownership confirmation ("yes, this is my address").
CREATE TABLE IF NOT EXISTS payout_accounts (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  method TEXT NOT NULL, -- jazzcash | easypaisa | sadapay | bank
  number TEXT NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payout_account ON payout_accounts(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'member', -- member | owner
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);

CREATE TABLE IF NOT EXISTS token_ledger (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, -- issue | referral_bonus | purchase | move_to_cash | move_fee | transfer_in | transfer_out | admin_transfer_in | admin_transfer_out | wheel_bet | wheel_win | codebreaker_bet | codebreaker_win | gold_converted | position_open | position_close | position_liquidated | withdrawal_sent | withdrawal_rejected | withdrawal_in | withdrawal_fee | clawback | milestone_payout | profit_share
  amount NUMERIC(18,2) NOT NULL,
  wallet TEXT NOT NULL DEFAULT 'atm', -- atm | cash | gold
  balance_after NUMERIC(18,2) NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  ref_type TEXT,
  ref_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_account ON token_ledger(account_id, created_at DESC);

-- PKR -> USDT conversions (owner-side tracker). Members pay the owner in
-- PKR (JazzCash / Easypaisa / bank) when they buy XP; the owner converts
-- that PKR to USDT on Binance/Bitget P2P himself (no automatic route
-- exists) and records each conversion here: how much PKR went in, how
-- much USDT came out, at which rate, on which exchange, with a reference.
CREATE TABLE IF NOT EXISTS pkr_usdt_conversions (
  id SERIAL PRIMARY KEY,
  pkr_amount NUMERIC(18,2) NOT NULL,
  usdt_amount NUMERIC(18,2) NOT NULL,
  rate_pkr_per_usdt NUMERIC(18,2) NOT NULL,
  exchange TEXT NOT NULL DEFAULT 'binance', -- binance | bitget
  reference TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_conv_created ON pkr_usdt_conversions(created_at DESC);

-- Owner wallet settings (2026-12-06): the owner's own Binance + Bitget
-- USDT deposit addresses, so PKR->USDT conversions and payouts go to the
-- right place. OWNER ONLY — these addresses must never appear in any
-- public endpoint or public HTML. Key/value store; only the keys the
-- owner saves exist. No address is ever hardcoded in the repo.
CREATE TABLE IF NOT EXISTS owner_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Notification read-state (2026-12-06): one row per account — the time
-- the member last marked all notifications seen. The feed itself is
-- derived from the token_ledger (no per-notification rows), so nothing
-- already recorded is lost. An event is unseen when it is newer than
-- this timestamp (or when no row exists yet).
CREATE TABLE IF NOT EXISTS notification_seen (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS transfers (
  id SERIAL PRIMARY KEY,
  from_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  to_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount NUMERIC(18,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS token_purchases (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount_xp NUMERIC(18,2) NOT NULL,
  amount_pkr NUMERIC(18,2) NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT 'jazzcash', -- jazzcash | easypaisa | bank | usdt
  receipt_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ
);
-- Expected USDT for a 'usdt' purchase (XP x live XP price / live P2P
-- rate, at submit time) so the owner can compare it with the real
-- transfer on BscScan at approval. NULL for PKR purchases.
ALTER TABLE token_purchases ADD COLUMN IF NOT EXISTS amount_usdt NUMERIC(18,2);

CREATE TABLE IF NOT EXISTS withdrawals (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  method TEXT NOT NULL, -- wallet (USDT / dollar wallet address)
  account_number TEXT NOT NULL,
  amount_xp NUMERIC(18,2) NOT NULL,
  amount_pkr NUMERIC(18,2) NOT NULL DEFAULT 0,
  amount_usd NUMERIC(18,2) NOT NULL DEFAULT 0, -- USD paid at approval: (amount_xp - 0.2 fee) * xpPkr / usdPkr
  status TEXT NOT NULL DEFAULT 'pending', -- awaiting_member_otp | pending | sent | rejected
  otp_code TEXT NOT NULL DEFAULT '',
  otp_expires_at TIMESTAMPTZ,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status, requested_at DESC);
-- Migration for databases created before 2026-12-06 (the CREATE above
-- already includes the column for fresh databases). Must sit AFTER the
-- CREATE: the ALTER fails on a fresh DB if it runs first.
ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS amount_usd NUMERIC(18,2) NOT NULL DEFAULT 0;

-- Withdrawal source (2026-12-07): a withdrawal comes from Cash or the
-- Game balance — the member picks the source on the Withdraw page.
-- Old rows are Cash withdrawals.
ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cash';

CREATE TABLE IF NOT EXISTS trades (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  side TEXT NOT NULL, -- buy | sell
  grams NUMERIC(18,4) NOT NULL,
  price_per_gram_xp NUMERIC(18,2) NOT NULL,
  total_xp NUMERIC(18,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wheel_spins (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  pick INTEGER NOT NULL,
  result INTEGER NOT NULL,
  bet_xp NUMERIC(18,2) NOT NULL,
  payout_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  won BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Code Breaker (Mastermind-style logical game). The server sets a secret
-- 4-digit code per game; the member guesses it in up to 8 tries. The
-- secret is NEVER sent to the client while the game is open — only after
-- it ends (won / lost) is it revealed. Win bonus by attempts used:
-- 1-4 tries = 5x stake, 5-6 = 3x, 7-8 = 2x. Lose = stake lost.
CREATE TABLE IF NOT EXISTS code_breaker_games (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  secret TEXT NOT NULL, -- 4 digits, server-side only while in progress
  stake_xp NUMERIC(18,2) NOT NULL,
  attempts_used INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'in_progress', -- in_progress | won | lost
  payout_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cb_account ON code_breaker_games(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS gold_prices (
  id SERIAL PRIMARY KEY,
  price_usd_per_oz NUMERIC(18,2) NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_gold_fetched ON gold_prices(fetched_at DESC);

-- XP price samples for the trading terminal chart (at most one row per
-- 10 minutes, written by the price sampler in src/prices.js).
CREATE TABLE IF NOT EXISTS xp_prices (
  id SERIAL PRIMARY KEY,
  price_pkr NUMERIC(18,2) NOT NULL,
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_xp_sampled ON xp_prices(sampled_at DESC);

-- Perpetual-style positions (LONG / SHORT, leveraged, isolated or
-- cross margin). No expiry — the member closes manually, or TP / SL /
-- liquidation closes them (evaluated on every positions read).
-- Two markets: 'xp' (the XP price, stored in PKR internally) and
-- 'btc' (the live BTC/USDT price from Binance, stored in USDT).
-- A BTC position's margin is staked in XP from ATM and converted to
-- USDT at the live XP price when opened (margin_usdt); P/L is computed
-- in USDT and credited back to ATM in XP at the live XP price on close.
-- No real BTC is bought or sold on any exchange — this is the site's
-- own terminal, the same CFD-style model as XP trading.
CREATE TABLE IF NOT EXISTS positions (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  market TEXT NOT NULL DEFAULT 'xp', -- xp | btc (missing = xp)
  direction TEXT NOT NULL, -- long | short
  margin_xp NUMERIC(18,2) NOT NULL,
  margin_usdt NUMERIC(18,4), -- BTC only: margin value in USDT at open
  leverage INTEGER NOT NULL DEFAULT 1,
  margin_mode TEXT NOT NULL DEFAULT 'isolated', -- isolated | cross
  entry_price_pkr NUMERIC(18,2), -- XP only (NULL for BTC)
  entry_price_usdt NUMERIC(18,4), -- BTC only (NULL for XP)
  tp_price_pkr NUMERIC(18,2),
  tp_price_usdt NUMERIC(18,4),
  sl_price_pkr NUMERIC(18,2),
  sl_price_usdt NUMERIC(18,4),
  status TEXT NOT NULL DEFAULT 'open', -- open | closed
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  close_reason TEXT, -- manual | tp | sl | liquidation
  pnl_xp NUMERIC(18,2) NOT NULL DEFAULT 0
);
-- Migration for live DBs created before the BTC market: add the new
-- columns (no-ops on fresh DBs) and relax entry_price_pkr to nullable
-- (BTC positions have no PKR entry price).
ALTER TABLE positions ADD COLUMN IF NOT EXISTS market TEXT NOT NULL DEFAULT 'xp';
ALTER TABLE positions ADD COLUMN IF NOT EXISTS margin_usdt NUMERIC(18,4);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS entry_price_usdt NUMERIC(18,4);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS tp_price_usdt NUMERIC(18,4);
ALTER TABLE positions ADD COLUMN IF NOT EXISTS sl_price_usdt NUMERIC(18,4);
ALTER TABLE positions ALTER COLUMN entry_price_pkr DROP NOT NULL;
CREATE INDEX IF NOT EXISTS idx_positions_account ON positions(account_id, status, opened_at DESC);

CREATE TABLE IF NOT EXISTS price_cache (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS milestone_payouts (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  bonus_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  investment_back_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  auto_withdrawn_xp NUMERIC(18,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | paid
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS owner_actions (
  id SERIAL PRIMARY KEY,
  action TEXT NOT NULL,
  target_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ip_blocks (
  ip TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  blocked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One-time data fix (2026-12-06): rename the existing root account to the
-- generic example name 'ABC' so the owner's personal name never appears on
-- the site. The root account is matched by its unique referral code
-- (EXP-6CV2E3) rather than by its old name, so the old name appears nowhere
-- in this repo. Idempotent: the name <> 'ABC' guard makes re-running the
-- schema after the rename match zero rows.
UPDATE accounts SET name = 'ABC' WHERE referral_code = 'EXP-6CV2E3' AND name <> 'ABC';
