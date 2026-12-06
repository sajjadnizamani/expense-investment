# Expense Investment — real app (standalone)

A deployable version of the Expense investment app: XP token, referral
system, XP-only trading terminal (LONG/SHORT, leverage, TP/SL), Lucky
Wheel, Code Breaker, and owner-approved withdrawals to a wallet address.
Node.js (Express) + PostgreSQL. Built for **$0 hosting with no credit
card**: Vercel free Hobby + Supabase free Postgres. Live at
https://expense-investment.vercel.app (see DEPLOY.md for the steps).

> This is the REAL app (data saves in Postgres). It is not the static demo.
> The demo site's data resets on reload; this app's data persists.

## Rules implemented (from the owner's spec)

- **XP token:** 1 XP = 5 Saudi Riyal (live rate from open.er-api.com,
  SAR base: xpUsd = 5 × rates.USD ≈ $1.33, xpEur = 5 × rates.EUR,
  xpPkr = 5 × rates.PKR ≈ 368 PKR, internal only). The site shows only
  the **live number** — "1 XP = 1.3333 USDT" on the landing
  (USDT only, on one line, never PKR, never the formula); the
  Trade XP chart label uses the same USDT-only price. The landing also
  has a live markets table (XP / BTC / Gold, real Binance klines with
  sparklines) in an exchange-style look with the site's own colours.
  Live price is
  fetched from open.er-api.com and cached for 1 hour; if the source is
  unreachable the last saved price is used and flagged stale. The live
  USD/PKR rate (same source, base USD) is also served as `usdPkr`, and
  the live BTC price (Binance ticker, CoinGecko fallback) as `btcUsd`.
- **Root account:** ABC, referral code `EXP-6CV2E3`. Every new
  account must register with a referral code. On verification the
  referrer gets **10 XP** in Cash ("you got 10 referral tokens").
- **Verification:** 6-digit code, valid 15 minutes. On the **email**
  channel the code is emailed automatically (Gmail SMTP, needs
  `SMTP_USER` + `SMTP_PASS` in the host env). SMS / WhatsApp have no
  gateway: the code is shown in the owner panel and the owner forwards
  it (WhatsApp / SMS / Email, one tap, prefilled).
- **Withdrawals** pay **only to a standard wallet address** (USDT /
  dollar wallet) at the **live dollar rate**, with a **flat 0.2 XP fee**
  per withdrawal. Buy XP is unchanged (JazzCash / Easypaisa / bank).
  Flow: wallet address (or a saved wallet address) + amount (Cash only,
  min 30 XP) + PIN → member email OTP → Pending → owner approves with
  one click. The receipt shows XP amount, fee 0.2 XP, net XP, USD amount
  (net XP × XP_PKR ÷ USD_PKR), wallet address and time; the USD amount
  is stored on the withdrawal row. The full withdrawn amount still
  credits the root account's ATM on approval. The owner panel's
  "Today's Withdrawals" box shows the total **USD** sent today.
- **Account status tags:** every account carries a status tag, shown as
  a small verified-badge (circle + tick) right next to the profile name
  — on the member's My Account page and in the owner panel's accounts
  list. Verified → colourless grey outline; Active (verified and holds
  XP, ATM + Cash > 0) → green; Withdraw (a withdrawal is pending or
  awaiting the member OTP) → blue. Blue beats green, green beats
  colourless; an unverified account shows no badge. The tag is computed
  server-side and returned as `statusTag` in `/me` and the owner
  overview. This is additional to the 4 Dec theme rule (active account
  theme green, inactive dull).
- **Wallets:** ATM (active tokens) and Cash (referral bonus + withdrawals).
  Withdrawal is **always via Cash**, minimum **30 XP**.
- **ATM → Cash:** free when Cash holds ≥ 30 XP **or** the account has
  ≥ 3 verified direct referrals; otherwise a **one-time 15 XP fee**
  unlocks it forever. The fee goes to the root (owner) account's ATM.
- **Transfers** account-to-account land in the receiver's **ATM**.
- **Direct ATM withdrawal** carries a **15 XP fee** (charged on approval).
- **Trade XP terminal (XP only — no gold, no other coin):** the terminal
  trades the XP price itself (stored in PKR internally; displayed in
  USDT — the chart axis, TP/SL inputs and position rows are all USDT).
  IQ Option-style layout: big candlestick chart on top
  (timeframes 15m / 1h / 1d, candle/line toggle, moving-average overlay,
  current-price line, price + time axes, auto-refresh every 30s),
  amount + direction controls below, open positions list. Tools like
  Bitget: LONG / SHORT, leverage 1x / 5x / 10x / 20x / 50x, margin mode
  Isolated and Cross, optional Take-Profit and Stop-Loss price inputs.
  Positions are perpetual (no expiry) — closed manually or by TP / SL /
  liquidation. Margin is staked in XP from ATM (min 2 XP). Notional =
  margin × entry price × leverage; P/L in PKR = price-move % × notional
  (LONG gains on a rise, SHORT on a fall); P/L in XP = P/L in PKR ÷
  current price; on close the ATM is credited margin + P/L. Isolated
  liquidation loses the staked margin; Cross liquidation also wipes the
  ATM balance backing it. Gold holdings from the old Gold vs XP trading
  were converted to XP once, at the last saved gold price
  (`gold_converted` ledger entries); holdings with no saved price were
  left untouched, never zeroed.
  **Honest limit: TP / SL / liquidation are evaluated server-side on
  every `GET /api/positions` call (and on close), not by a 24/7 engine.
  The frontend polls positions every 30s while the trading tab is open,
  so closes happen within ~30s while the site is in use — not while
  nobody has it open.**
- **Code Breaker:** Mastermind-style logic game. The server generates a
  secret 4-digit code (crypto random) per game. Stake min **2 XP** (ATM
  first, then Cash, same as the wheel). **8 attempts** max; after each
  guess the server returns only exact matches (right digit, right
  place) and partial matches (right digit, wrong place) — the secret is
  never revealed until the game ends. Win by solving within 8 attempts:
  ≤ 4 tries = **5x** stake, 5–6 = **3x**, 7–8 = **2x** (bonus to ATM,
  ledger entry). Lose (no solve in 8) → the stake is lost.
- **Landing page:** the logged-out home view is a professional landing
  — a concrete hero ("Trade XP. Earn Profit. Withdraw in USDT.") over a
  live BTC/Gold trading scene (real Binance 15m klines, toggleable
  BTC/Gold, real volume bars, HD canvas) with a LIVE XP 24h change
  arrow next to the price (the arrow follows the real 24h change from
  GET /api/token-price), live animated Trade XP + Code Breaker previews
  (labelled previews, login still required to play), and the
  registration form in a card right up front (same `/api/register` flow:
  name, email, PIN, referral code required, channel picker), live stats
  strip (1 XP in USDT on one line, 24h High/Low in USDT, Remaining in
  USDT), "How it works" briefing,
  share section (WhatsApp, Facebook, copy-referral-link — shares the
  site), and SEO meta (title, description, keywords, Open Graph +
  Twitter cards, `og-image.png` 1200×630 in the demo palette). Logged-in
  users see their dashboard exactly as before.
- **Lucky Wheel:** bet minimum **2 XP**, pick 0–9. If the pin lands on
  your number the bet becomes **10x**; otherwise the bet is lost. The
  result is drawn server-side with cryptographic randomness.
- **15-referral milestone:** at 15 verified direct referrals a payout is
  created (investment back = all approved token purchases, in XP, plus an
  extra bonus the owner sets). When the owner marks it paid, the account
  life ends (status `ended`) — a new account must be bought to earn
  referral profit again.
- **Withdrawal approval:** a member requests (wallet address + amount).
  The request stays **Pending**. The owner approves with **one click**
  (the "Approve & Send — 1 tap" button in the owner panel — no code
  needed) and it is marked **Sent** with method, wallet address, XP
  amount, fee, net XP, USD amount and time. No withdrawal happens
  without owner approval.
- **Owner panel fully hidden:** the word "Admin" appears nowhere on the
  member site — no nav item, no footer link. The panel opens only by
  tapping the site title **5 times**. Member pages: Home, My Account,
  XP Wallet, Trade XP, Lucky Wheel, Code Breaker, Referral, Withdraw, Verify.
- **Owner PIN:** the owner sets it on first use via the `ADMIN_PIN`
  environment variable (no default). The PIN value is never stored in
  code, in git, or in the database. If it is not set, owner login is refused.
- **Security:** 5 wrong PIN tries block the account **and** the IP until
  the owner unblocks them. Only the owner can create the first (root)
  account and issue XP. All money movements run in database transactions
  and are written to an audit ledger. **Forgotten member PIN:** only the
  owner can reset it — Owner Panel → "Reset a member PIN" (email + new
  4–8 digit PIN, `POST /api/owner/reset-pin`); the member then logs in
  with the new PIN, withdrawals stay locked for 24 hours, and any
  PIN-failure block is cleared. There is no self-serve reset, and
  `/api/change-pin` still needs the current PIN.

## Project layout

```
expense-real-deploy/
  server.js            entry point (loads .env, applies schema, listens)
  src/
    appFactory.js        Express app factory (no listen — testable)
    db.js              Postgres pool (or in-memory pg-mem for tests)
    prices.js          live XP + USD prices, DB-backed cache, XP candles
    auth.js            PIN hashing, sessions, owner-PIN gate
    routes.js          public + member API
    adminRoutes.js     owner API (paths under /api/owner)
  public/
    index.html         single-page frontend (landing + dashboard)
    styles.css         bright green / teal / gold, dark navy text
    app.js             frontend logic (5-tap owner entry included)
    og-image.png       social share image (1200x630, demo palette)
  scripts/
    make-og-image.py   regenerates public/og-image.png (PIL)
  schema.sql           PostgreSQL schema (idempotent)
  seed.js              create the root account from the command line
  test/smoke.js        end-to-end smoke test (in-memory Postgres)
  render.yaml          Render Blueprint (free web service)
  .env.example         all variables, no real secrets
  README.md            this file
  DEPLOY.md            exact deploy steps (Render + Supabase, $0, no card)
```

## Run locally

```bash
npm install
cp .env.example .env        # fill in DATABASE_URL for a real Postgres
npm start                   # http://localhost:3000
```

Smoke test (no database server needed — uses in-memory Postgres):

```bash
npm test                    # 186 checks: register/verify, email OTP,
                            # wallets, fees, transfers, wallet withdrawals
                            # (fee + USD math), Code Breaker, status tags,
                            # landing + price rule, gold conversion, XP
                            # candles, positions (TP/SL/liquidations),
                            # PIN block, 15-referral milestone, owner
                            # panel, no-"Admin" text
```

Seed the root account (local dev or first deploy):

```bash
node seed.js --name "ABC" --email you@example.com --pin 1234
# referral code defaults to EXP-6CV2E3 (override: ROOT_REFERRAL_CODE=...)
```

## API (all JSON, `/api`)

Public: `GET /health`, `GET /token-price` (now includes 24h XP stats:
`xp24hHigh`, `xp24hLow`, `xp24hChangePct`, `xp24hSince`, `xp24hSamples`,
`xp24hFull`, plus `xpUsdt`, `xpEur`, `xpBtc`, `btcUsd`), `GET /xp-candles`,
`GET /market-candles?symbol=BTCUSDT|PAXGUSDT` (real Binance 15m klines;
Gold falls back to a live line from sampled gold prices), `GET /leaderboard`,
`POST /register`, `POST /verify`, `POST /resend-code`, `POST /login`.

Member (header `Authorization: Bearer <token>`): `GET /me`,
`GET /resolve-account`, `POST /change-pin`, `POST /anti-phishing`,
`GET /notifications`, `POST /notifications/seen`,
`POST /payout-accounts`, `GET /payout-accounts`,
`DELETE /payout-accounts/:id`,
`POST /move-to-cash`, `POST /send-tokens`, `POST /token-purchase`,
`GET /purchases`, `POST /positions/open`, `POST /positions/close`,
`GET /positions`, `POST /wheel`, `POST /codebreaker/start`,
`POST /codebreaker/guess`, `GET /codebreaker/history`,
`POST /withdraw`, `POST /withdraw/confirm`, `GET /withdrawals`, `GET /ledger`.

The landing also has a public leaderboard (top referrers / top
traders), an FAQ section, and a PWA manifest (`/manifest.json` +
`/icon-192.png` + `/icon-512.png`) so the site can be installed on a
phone home screen. Every OTP email prints the member's anti-phishing
phrase (set in My Account, PIN-verified) so a real email can be told
from a fake one.

Owner (header `Authorization: Bearer <owner-token>`, paths `/api/owner/*`):
`POST /login`, `GET /overview`, `POST /create-account`,
`POST /issue-tokens`, `POST /approve-purchase`,
`POST /approve-withdrawal`, `POST /reject-withdrawal`,
`POST /suspend`, `POST /clawback`, `POST /mark-milestone-paid`,
`POST /unblock`, `POST /verify-now`, `POST /reset-pin`, `POST /pkr-usdt`,
`GET /pkr-usdt`, `GET /profit-preview`, `POST /distribute-profit`,
`GET /wallets`, `POST /wallets`.

Public: `GET /api/p2p-rate` — live Binance P2P USDT/PKR best BUY rate
(cached 5 minutes, stale flag when unreachable).
`GET /api/usdt-address` — the owner's single saved Bitget USDT deposit
address + network (a receiving address is meant to be shared publicly;
it returns nothing else owner-related, and nulls when unset).

## Honest limits of this build

- **Profit distribution is an owner-controlled credit.** The owner
  trades himself and pays members a percentage profit from his own
  trading. The site cannot verify the owner's trading profit, so the
  owner must only distribute real gains. Members see only the credit
  ("Profit share" + period) in their wallet and notifications — never
  the trading behind it.
- **PKR -> USDT has no automatic route.** Members pay in PKR; the owner
  converts it to USDT on Binance/Bitget P2P himself and records each
  conversion in the owner panel. The live P2P rate shown on the site is
  Binance's public best BUY rate (cached 5 minutes); Bitget's P2P API
  is for verified merchants only, and Binance has no official P2P buy
  API — so no code can place the P2P trade for the owner. The owner's
  own Binance + Bitget USDT deposit addresses are saved once in the
  owner panel ("My wallets", owner-PIN only); the conversion form shows
  the destination wallet for the exchange picked. The Bitget network
  defaults to BEP20 (BNB Smart Chain).
- **Buy XP with USDT (BEP20).** Members can also pay USDT directly to
  the owner's single saved Bitget deposit address (shown in the Buy XP
  form with a copy button — a receiving address is meant to be shared;
  the Binance address stays owner-only and is never shown to buyers).
  The amount to send is XP x live XP price / live P2P rate; the receipt
  is the BscScan transaction hash, which the owner verifies on BscScan
  (link in the owner panel, next to the expected USDT amount) before
  approving. No PKR changes hands on a USDT purchase, so its PKR amount
  is stored as 0 and it does not count in "today's PKR received".
  PKR methods (JazzCash / Easypaisa / bank) are unchanged.
- **Buy XP via PKR → USDT (self-convert).** A buyer with only PKR can
  convert it himself: the Buy XP form shows a short Urdu step guide
  (make his own Binance/Bitget account, verify with CNIC, buy USDT on
  P2P with JazzCash/Easypaisa/bank, send the USDT on BEP20 to the same
  single deposit address, submit the transaction hash) plus a link to
  Binance P2P. It follows the exact same purchase/approval path as
  'usdt' and is stored as method 'pkr-usdt' (PKR amount 0). The owner's
  PKR account and name are never involved. No Bitget P2P link is shown
  (every Bitget P2P URL checked returned 404).
- **Withdrawals go to the member's Binance account (BEP20).** The
  withdrawal screen says so, and the destination field is labelled
  "Your Binance USDT deposit address (BEP20 network)" with the helper
  "Binance app → Deposit → USDT → Network BEP20 → copy the address."
  The address must be a valid EVM address (0x + 40 hex) — server- and
  client-side; a TRC20 address is rejected because it cannot receive
  USDT on BEP20. Cash-only, min 30 XP, 0.2 XP fee, member OTP and
  owner approval are unchanged.
- **Email OTP (free, Gmail SMTP).** Registration codes (channel
  'email') and withdrawal member OTPs are emailed automatically when
  `SMTP_USER` + `SMTP_PASS` (a Gmail app password) are set in the host
  environment. Without them the app still works: codes appear in the
  owner panel and the owner forwards them by hand.
- **No SMS / WhatsApp gateway.** SMS and WhatsApp codes are still
  forwarded by the owner from the panel. Automatic SMS/WhatsApp
  delivery needs a paid gateway (see DEPLOY.md).
- **No JazzCash / Easypaisa payout API.** Withdrawals pay to a wallet
  address in USD at the live dollar rate; the one-click approval marks a
  withdrawal as Sent and records the receipt. Moving real money still
  needs the owner to send it from his own wallet.
- **TP / SL / liquidation are NOT a 24/7 engine.** They are evaluated
  when the site is polled (`GET /api/positions`, every 30s while the
  trading tab is open). A position can sit past its TP/SL while nobody
  has the site open.
- **Free-tier behaviour.** Vercel Hobby does not sleep like Render's
  free tier. Supabase free pauses after 7 days idle (restore from the
  dashboard; data is kept). Render's own free Postgres is NOT used — it
  expires after 30 days.
- **PINs are 4–8 digits** and are hashed with bcrypt. Member sessions
  last 30 days. The owner session also lasts 30 days.
