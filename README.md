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
- **Wallets:** ATM (active tokens), Cash (referral bonus + withdrawals),
  and **Game balance** (play money — see below). Withdrawal is **always
  via Cash**, minimum **30 XP**.
- **Game balance (2026-12-06, owner order):** games (Lucky Wheel, Code
  Breaker) and trades draw their stake/margin from the Game balance
  ONLY — never directly from ATM. The member transfers XP from ATM →
  Game balance first (minimum **10 XP** per transfer, no maximum;
  `POST /api/move-to-game`, PIN-verified); winnings and trade close
  proceeds (margin + P/L) return to the Game balance. The member can
  move Game balance back to ATM anytime with no minimum
  (`POST /api/move-from-game`, PIN-verified). Minimum stake/margin is
  **10 XP** for every game (wheel bet ≥ 10, code-breaker stake ≥ 10)
  and every trade (margin ≥ 10 XP), enforced server-side. Below the
  stake/margin the game/trade is refused with "First transfer tokens
  to your game balance — minimum 10 XP". The Game balance is the
  member's own allocated XP, not new XP — it is part of the live
  total supply (see below).
- **ATM → Cash:** free when Cash holds ≥ 30 XP **or** the account has
  ≥ 3 verified direct referrals; otherwise a **one-time 15 XP fee**
  unlocks it forever. The fee goes to the root (owner) account's ATM.
- **Transfers** account-to-account land in the receiver's **ATM**.
- **Direct ATM withdrawal** carries a **15 XP fee** (charged on approval).
- **Trade terminal (markets XP + BTC + Gold):** the terminal trades XP,
  BTC and Gold side by side (market switcher XP / BTC / Gold; XP trading
  is unchanged). BTC and Gold positions price live BTC/USDT and PAXG/USDT
  from Binance — the margin is staked in XP from the Game balance and converted to
  USDT at the live XP price when opened; notional = margin USDT ×
  leverage ÷ market price; P/L is computed in USDT and credited back to
  ATM in XP at the live XP price on close. The BTC and Gold charts show
  the live Binance 15m klines (bucketed to 1h/1d when those timeframes
  are picked); the XP chart shows XP candles as before. Gold falls back
  to a live line from sampled gold prices when PAXG klines are
  unavailable. Chart label: XP keeps "1 XP = 1.3333 USDT"; BTC shows
  "1 BTC = $X" and Gold shows "1 oz Gold = $X" (live prices in USDT).
  Leverage 1x/5x/10x/20x/50x, Isolated + Cross, optional TP/SL — same as
  XP; liquidation rules are the same (isolated: full margin loss; cross:
  margin + available ATM). Positions show their market (XP, BTC or Gold)
  in the open list and history. **Honest scope: this is the site's own
  terminal — the same CFD-style model as XP trading (positions in the
  DB, P/L from live prices). No real BTC or Gold is bought or sold on
  any exchange; nothing here claims real exchange execution.** XP
  positions price XP itself (stored in PKR internally; displayed in
  USDT — the chart axis, TP/SL inputs and
  position rows are all USDT). IQ Option-style layout: big candlestick
  chart on top (timeframes 15m / 1h / 1d, candle/line toggle,
  moving-average overlay, current-price line, price + time axes,
  auto-refresh every 30s), amount + direction controls below, open
  positions list. Tools like Bitget: LONG / SHORT, leverage 1x / 5x /
  10x / 20x / 50x, margin mode Isolated and Cross, optional Take-Profit
  and Stop-Loss price inputs. Positions are perpetual (no expiry) —
  closed manually or by TP / SL / liquidation. Margin is staked in XP
  from ATM (min 2 XP). Notional = margin × entry price × leverage; P/L
  in PKR = price-move % × notional (LONG gains on a rise, SHORT on a
  fall); P/L in XP = P/L in PKR ÷ current price; on close the ATM is
  credited margin + P/L. Isolated liquidation loses the staked margin;
  Cross liquidation also wipes the ATM balance backing it. Gold holdings
  from the old Gold vs XP trading were converted to XP once, at the last
  saved gold price (`gold_converted` ledger entries); holdings with no
  saved price were left untouched, never zeroed.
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

## Live supply + the house model (minting allowed)

Total XP on the site is **live** — the admin can generate (mint) XP
at any time through `POST /api/owner/issue-tokens`, so the total
grows whenever new XP is issued. Every other movement is a transfer
between accounts.

- **Definition:** total supply = Σ(every account's ATM + Cash + Game
  balance) + Σ(open position margins). `GET /api/owner/supply` returns
  `{ totalSupply, actual, houseAtm, houseCash, houseGame,
  gameTotal, membersTotal, circulating, openMargins, warning }`, where
  `totalSupply` IS the live total (always equal to `actual`) and
  `circulating` is what members hold (ATM + Cash + Game + open margins)
  and the house holds its own balances. The Owner Panel shows the same
  split on a supply card. `warning` is always null — there is no fixed
  total to drift from anymore.
- **The house:** the root account (first account with no referrer —
  ABC / EXP-6CV2E3) is the house. It pays every win/bonus, and
  collects every loss/fee/withdrawal. The admin can also mint new XP
  to any account — including the house itself, to fund payouts — at
  any time through Issue XP.
- **Boot (in `runSchema`):** no top-up anymore — `topUpSupply` only
  reads the live total and clears any stale `supply_overage` row left
  over from the old fixed-supply days. Nothing is ever created on
  boot; only the admin's explicit Issue XP creates new XP.
- **House-funded, in every flow (except issuing):** issue-tokens
  MINTS new XP — nothing is deducted from the house, so it works
  even when the house holds 0 XP. Approved token purchases are paid
  out of the house ATM;
  referral bonus (flat 10 XP Cash) comes from the house ATM; Lucky
  Wheel and Code Breaker stakes go to the house ATM and wins are paid
  from it; trading P/L settles against the house (wins paid from the
  house ATM, losses and liquidated margins to the house ATM — one
  `house_settlement` ledger row on the house account per close);
  withdrawals return the XP to the house ATM on approval (plus the 0.2
  XP and 15 XP direct-ATM fees); the ATM→Cash one-time 15 XP fee goes
  to the house ATM; profit distribution and milestone payouts (bonus +
  investment back) are paid from the house ATM; clawed-back XP returns
  to the house ATM instead of vanishing; legacy gold holdings convert
  out of the house ATM.
- **House-insufficiency rules (safe by default — wins are never
  minted, only Issue XP creates new XP):**
  - *Games (rejected BEFORE they start):* a Lucky Wheel bet is
    rejected (`house_insufficient`) unless the house holds the maximum
    payout (bet × 10); a Code Breaker game is rejected unless the
    house holds the maximum payout (stake × 5). A win the house cannot
    cover at payout time also fails instead of minting (the attempt is
    not consumed).
  - *Trading:* a close whose win the house cannot cover fails with
    `house_insufficient` and the position stays open; the automatic
    TP/SL/liquidation evaluation skips such a position instead of
    failing the whole evaluation. Liquidations always settle (the
    house collects).
  - *Purchase / profit / milestone:* refused up front with
    `house_insufficient` when the house cannot cover the amount.
    (Issue XP is the exception — it mints, so it never fails for
    house_insufficient.)
  - *Referral bonus:* skipped and logged when the house cannot cover
    the 10 XP — the member is still verified, only the bonus is not
    paid.
  - *The house account's own trades* settle internally (it is both
    sides): only the staked margin returns to its ATM; the P/L is
    house money either way. This keeps the total unchanged even if
    the house account itself trades.

## Audit vs invisibility (admin access)

Two separate paths, by design. The **member path** (member login with
email + PIN → dashboard) is exactly as if only the member has access.
The **admin path** (owner login with the owner PIN → Owner Panel →
referral-code lookup or accounts-list View → any account, plus Transfer
with only the owner PIN) lives ONLY inside the Owner Panel, behind the
owner PIN, inside the owner's own logged-in account — never on a public
page, never from a standalone form, and it ends when the owner logs
out. The root account is admin-only: it is the account the owner logs
into to access everything, not a regular member account.

The client must NOT know the owner also has access to their account:

- **No admin-related UI, badge, notice or wording anywhere
  member-facing** — no "admin"/"owner" wording in any member view,
  ledger/activity entry, notification, or email. The word "owner" that
  members already see in the FAQ (approving withdrawals, forwarding
  codes) describes the site's long-standing approval role, not account
  access — nothing there reveals the owner can open an account.
- **Neutral member-facing ledger entries:** an owner-initiated
  movement looks exactly like an ordinary one on the member's side
  (owner transfers use the same `transfer_out` / `transfer_in` kinds
  and "Transfer: sent/received …" notes as member transfers; the
  issue note is "XP issued"; a clawback reads "XP removed"; a rejected
  withdrawal reads "Withdrawal of X XP was rejected"). The member's
  balance still reconciles — nothing reveals who moved it.
- **Full audit, owner-only:** every owner view and transfer (and every
  other owner action) is written to `owner_actions` with the full
  detail (who acted, from which account, to which account, amount,
  time), visible only in the Owner Panel. The house's own
  `house_settlement` ledger rows exist for the same reason (the house
  account's ledger is owner-only).
- **Delete account (2026-12-06, owner order):** the Owner Panel
  accounts list has a Delete button per member account (two taps —
  the first arms it, the second deletes; the root account has no
  Delete button and can NEVER be deleted). `POST
  /api/owner/delete-account` (owner PIN session only; member token →
  403, no session → 401) closes open positions at the current price
  (margin + P/L settles like a manual close, loss capped at the
  backing) and returns the account's full ATM + Cash + Game balance
  to the house ATM — the total supply never moves. Sessions are
  invalidated, referred accounts stay intact, the freed email can
  register again, and the delete is audit-logged in `owner_actions`
  (name/email/referral + balances returned). The deleted account
  simply stops existing (login fails); nothing member-facing mentions
  the delete.
- **One email = one account (2026-12-06, owner order):** every email
  is normalized (trim + lowercase) at registration, owner
  create-account and login, and every email lookup is
  case-insensitive (`WHERE LOWER(email) = $1`, inputs already trimmed
  in JS) — a second account on the same email in any casing is
  refused with "An account with this email already exists." The Owner
  Panel Accounts section flags existing case-insensitive duplicate
  email groups so the admin can delete the extra account with the
  Delete button above; nothing is ever deleted or merged
  automatically. No `UNIQUE LOWER(TRIM(email))` index is added — it
  would fail while a legacy duplicate exists.
- **Android app (2026-12-06, owner order):** the site links to its own
  Android app — a "Download App (Android)" button in the top nav and
  in the hero, pointing to `/Expense-Investment.apk`, which is the
  built APK hosted in the repo at `public/Expense-Investment.apk`
  (Vercel serves it from the site itself, so the link never expires).
  The app (v2.0, package `com.sajjad.expenseinvestment`) is a WebView
  that loads the LIVE site — the app IS the live site, so login, XP,
  trading, games and withdrawals all work through it. (The old v1.0
  APK was a static demo that saved nothing and is NOT linked.) Build
  notes: `~/workspace/apk/expense-investment/BUILD_NOTES.md`.

## API (all JSON, `/api`)

Public: `GET /health`, `GET /token-price` (now includes 24h XP stats:
`xp24hHigh`, `xp24hLow`, `xp24hChangePct`, `xp24hSince`, `xp24hSamples`,
`xp24hFull`, plus `xpUsdt`, `xpEur`, `xpBtc`, `btcUsd`, `goldUsd`), `GET /xp-candles`,
`GET /market-candles?symbol=BTCUSDT|PAXGUSDT` (real Binance 15m klines;
Gold falls back to a live line from sampled gold prices), `GET /leaderboard`,
`POST /register`, `POST /verify`, `POST /resend-code`, `POST /login`.

Member (header `Authorization: Bearer <token>`): `GET /me`,
`GET /resolve-account`, `POST /change-pin`, `POST /anti-phishing`,
`GET /notifications`, `POST /notifications/seen`,
`POST /payout-accounts`, `GET /payout-accounts`,
`DELETE /payout-accounts/:id`,
`POST /move-to-cash`, `POST /send-tokens`, `POST /token-purchase`,
`GET /purchases`, `POST /positions/open` (body `market`: `xp` | `btc` | `gold`),
`POST /positions/close`, `GET /positions` (positions carry `market`;
BTC and Gold rows carry USDT prices + `pnlUsdt`), `POST /wheel`,
`POST /codebreaker/start`, `POST /codebreaker/guess`,
`GET /codebreaker/history`, `POST /withdraw`, `POST /withdraw/confirm`,
`GET /withdrawals`, `GET /ledger`.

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
`GET /wallets`, `POST /wallets`,
`GET /account/:id` (view any member's full account — balances, open
positions, ledger, referrals, saved wallet addresses; the view is
audit-logged), `GET /account-by-code/:code` (open a member's full
account by entering only their referral code — the lookup lives only
inside the Owner Panel, behind the owner PIN; same audit log),
`GET /supply` (fixed-supply readout — see below),
`POST /transfer` (move XP from any member's ATM to any other account's
ATM — authenticated ONLY by the owner PIN, re-verified server-side;
the member's PIN is never needed; the full detail is audit-logged in
`owner_actions`, while the ledger entries on both accounts use neutral
wording — see "Audit vs invisibility" below). A member session
calling an owner endpoint gets 403 `owner_forbidden`.

Public: `GET /api/p2p-rate` — live Binance P2P USDT/PKR best BUY rate
(cached 5 minutes, stale flag when unreachable).
`GET /api/usdt-address` — the owner's single saved Bitget USDT deposit
address + network (a receiving address is meant to be shared publicly;
it returns nothing else owner-related, and nulls when unset).

## Member dashboard layout

- **My Account** shows, in order: the **Play games** card first
  (Trade XP / Lucky Wheel / Code Breaker buttons opening the real game
  views), the **My Profile** card (closed by default — account details,
  security phrase and Change PIN live inside it, never openly on the
  dashboard), the **Referral** card (own referral code, copy-link button
  with the same `location.origin + '/?ref=' + code` link as the landing
  share section, verified-referral count, flat 10 XP bonus earned, and
  the referred-accounts list), and **Recent activity**. The landing
  SHARE section and the Referral tab are unchanged.
- **Verification lives under Withdraw**: the Verify form sits in the
  Withdraw view (shown only while the account is unverified, with the
  reason — verification is needed before withdrawing). There is no
  Verify tab and no verification form on the dashboard.
- **Notifications** have no nav tab: a **bell in the top bar** (with the
  unread-count badge) opens the notifications list as a dropdown panel
  (tap again or outside to close); "Mark all seen" clears the badge via
  `POST /api/notifications/seen`. The bell shows only when logged in.
- **Logout goes home**: logging out (either button) ends the server
  session, clears every member-only surface (balances, positions,
  ledger, account details, referral data, withdrawal requests), and
  switches the view back to HOME with the Login form visible.
- **Account name next to Logout**: the top bar shows the logged-in
  account holder's name beside the Logout button (truncated on mobile).
  The account chip on the home page also has a **My Account** button.
- **Fresh pages, no stale cache**: the HTML document and the app's own
  JS/CSS are served with `Cache-Control: no-cache, no-store,
  must-revalidate` (set both in the app and in `vercel.json` headers),
  so a phone never shows a cached copy from before a deploy. API
  responses are untouched.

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
