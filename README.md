# Expense Investment — real app (standalone)

A deployable version of the Expense investment app: XP token, referral
system, Gold vs XP trading, Lucky Wheel, and owner-approved withdrawals.
Node.js (Express) + PostgreSQL. Built for **$0 hosting with no credit
card**: Render free web service + Supabase free Postgres.

> This is the REAL app (data saves in Postgres). It is not the static demo.
> The demo site's data resets on reload; this app's data persists.

## Rules implemented (from the owner's spec)

- **XP token:** 1 XP = 1 yuan (live CNY→PKR rate) + Rs. 25. The screen
  shows only "XP"; the PKR value of all tokens is shown as Remaining.
  Live price is fetched from open.er-api.com and cached for 1 hour; if
  the source is unreachable the last saved price is used and flagged stale.
- **Root account:** ABC, referral code `EXP-6CV2E3`. Every new
  account must register with a referral code. On verification the
  referrer gets **10 XP** in Cash ("you got 10 referral tokens").
- **Verification:** 6-digit code, valid 15 minutes. There is no SMS
  gateway in this build: the code is shown in the owner panel and the
  owner forwards it (WhatsApp / SMS / Email, one tap, prefilled).
- **Wallets:** ATM (active tokens) and Cash (referral bonus + withdrawals).
  Withdrawal is **always via Cash**, minimum **30 XP**.
- **ATM → Cash:** free when Cash holds ≥ 30 XP **or** the account has
  ≥ 3 verified direct referrals; otherwise a **one-time 15 XP fee**
  unlocks it forever. The fee goes to the root (owner) account's ATM.
- **Transfers** account-to-account land in the receiver's **ATM**.
- **Direct ATM withdrawal** carries a **$15 fee** (charged on approval).
- **Gold vs XP trading:** live gold price (gold-api.com, no key) converted
  to XP per gram. Buying and selling change real balances (real P/L).
  Candles are built from spot prices sampled by this server; history
  grows over time.
- **Lucky Wheel:** bet minimum **2 XP**, pick 0–9. If the pin lands on
  your number the bet becomes **10x**; otherwise the bet is lost. The
  result is drawn server-side with cryptographic randomness.
- **15-referral milestone:** at 15 verified direct referrals a payout is
  created (investment back = all approved token purchases, in XP, plus an
  extra bonus the owner sets). When the owner marks it paid, the account
  life ends (status `ended`) — a new account must be bought to earn
  referral profit again.
- **Withdrawal approval:** a member requests (JazzCash / Easypaisa / Bank
  + account number + amount). The request stays **Pending**. The owner
  approves with **one click** (tap the OTP code in the owner panel) and it
  is marked **Sent** with method, number, amount and time. No withdrawal
  happens without owner approval.
- **Owner panel fully hidden:** the word "Admin" appears nowhere on the
  member site — no nav item, no footer link. The panel opens only by
  tapping the site title **5 times**. Member pages: Home, My Account,
  XP Wallet, Trading, Lucky Wheel, Referral, Withdraw, Verify.
- **Owner PIN:** the owner sets it on first use via the `ADMIN_PIN`
  environment variable (no default). The PIN value is never stored in
  code, in git, or in the database. If it is not set, owner login is refused.
- **Security:** 5 wrong PIN tries block the account **and** the IP until
  the owner unblocks them. Only the owner can create the first (root)
  account and issue XP. All money movements run in database transactions
  and are written to an audit ledger.

## Project layout

```
expense-real-deploy/
  server.js            entry point (loads .env, applies schema, listens)
  src/
    app.js             Express app factory (no listen — testable)
    db.js              Postgres pool (or in-memory pg-mem for tests)
    prices.js          live XP + gold prices, DB-backed cache
    auth.js            PIN hashing, sessions, owner-PIN gate
    routes.js          public + member API
    adminRoutes.js     owner API (paths under /api/owner)
  public/
    index.html         single-page frontend
    styles.css         bright green / teal / gold, dark navy text
    app.js             frontend logic (5-tap owner entry included)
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
npm test                    # 41 checks: register/verify, wallets, fees,
                            # transfers, withdrawals, wheel, gold, PIN block,
                            # 15-referral milestone, owner panel, no-"Admin" text
```

Seed the root account (local dev or first deploy):

```bash
node seed.js --name "ABC" --email you@example.com --pin 1234
# referral code defaults to EXP-6CV2E3 (override: ROOT_REFERRAL_CODE=...)
```

## API (all JSON, `/api`)

Public: `GET /health`, `GET /token-price`, `GET /gold-market`,
`POST /register`, `POST /verify`, `POST /resend-code`, `POST /login`.

Member (header `Authorization: Bearer <token>`): `GET /me`,
`GET /resolve-account`, `POST /change-pin`,
`POST /payout-accounts`, `GET /payout-accounts`,
`DELETE /payout-accounts/:id`,
`POST /move-to-cash`, `POST /send-tokens`, `POST /token-purchase`,
`GET /purchases`, `POST /buy-gold`, `POST /sell-gold`, `POST /wheel`,
`POST /withdraw`, `POST /withdraw/confirm`, `GET /withdrawals`, `GET /ledger`.

Owner (header `Authorization: Bearer <owner-token>`, paths `/api/owner/*`):
`POST /login`, `GET /overview`, `POST /create-account`,
`POST /issue-tokens`, `POST /approve-purchase`,
`POST /approve-withdrawal`, `POST /reject-withdrawal`,
`POST /suspend`, `POST /clawback`, `POST /mark-milestone-paid`,
`POST /unblock`, `POST /verify-now`.

## Honest limits of this build

- **Email OTP (free, Gmail SMTP).** Registration codes (channel
  'email') and withdrawal member OTPs are emailed automatically when
  `SMTP_USER` + `SMTP_PASS` (a Gmail app password) are set in the host
  environment. Without them the app still works: codes appear in the
  owner panel and the owner forwards them by hand.
- **No SMS / WhatsApp gateway.** SMS and WhatsApp codes are still
  forwarded by the owner from the panel. Automatic SMS/WhatsApp
  delivery needs a paid gateway (see DEPLOY.md).
- **No JazzCash / Easypaisa payout API.** The one-click approval marks a
  withdrawal as Sent and records the receipt. Moving real rupees needs a
  merchant payout account + funded wallet (see DEPLOY.md).
- **Free-tier behaviour.** Render's free web service sleeps after 15
  minutes idle (first visit takes ~1 minute to wake). Supabase free
  pauses after 7 days idle (restore from the dashboard; data is kept).
  Render's own free Postgres is NOT used — it expires after 30 days.
- **PINs are 4–8 digits** and are hashed with bcrypt. Member sessions
  last 30 days. The owner session also lasts 30 days.
