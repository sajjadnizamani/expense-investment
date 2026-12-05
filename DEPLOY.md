# DEPLOY — Expense Investment on free hosting ($0, no credit card)

Target: **Render free web service** (app) + **Supabase free Postgres**
(database). No credit card is needed for either free tier. The app gets a
free `*.onrender.com` address; an optional free subdomain is covered in
step 5.

Time needed: about 30–45 minutes (mostly waiting for the first deploy).
You need: an email address (use the existing Gmail) and a GitHub account
(free, email signup). Nothing is bought and no card is entered anywhere.

> Do NOT use Render's free Postgres: it expires after 30 days and is
> deleted. Supabase free Postgres is permanent (it pauses after 7 days
> idle, but the data is kept and restored from the dashboard).

> **Update (Dec 2026): Render now asks for a credit card even to create
> a Free web service, so Step 3 (Render) no longer works without a card.
> Use Step 3B (Vercel) instead — free, no card, same Supabase database.
> The app code already supports both (see `api/index.js` + `vercel.json`).**

---

## Step 1 — Supabase: free database (10 minutes)

1. Go to **supabase.com** → **Start your project** → sign up with
   GitHub or email (no card).
2. **New project**: name it `expense-investment`, set a database
   password (write it down — it is the only copy), pick a region close
   to Pakistan (e.g. Mumbai / Singapore), Create.
3. Wait for the project to finish provisioning.
4. Left menu → **SQL Editor** → **New query**. Open `schema.sql` from
   this folder, paste the whole file, press **Run**. It must report
   success (no errors).
5. Left menu → **Settings → Database** → find **Connection string** →
   choose the **Session pooler** tab (port **5432**). Copy the string.
   It looks like:
   `postgres://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`
   Replace `<password>` with the database password from step 2.
   - Use the **Session pooler** (port 5432), NOT the direct string:
     the direct string is IPv6-only and Render cannot reach it.
   - This string is a secret: never paste it in chat or commit it.

## Step 2 — Put the code on GitHub (5 minutes)

On your own computer (or any machine with git):

```bash
cd expense-real-deploy
git init
git add .
git commit -m "Expense Investment v1.0"
```

Then on github.com create an empty repository named
`expense-investment` (no README, no .gitignore), and:

```bash
git remote add origin https://github.com/<your-username>/expense-investment.git
git branch -M main
git push -u origin main
```

Check that `.env` is NOT in the repo (there is no `.env` file in this
folder — only `.env.example`). Never commit real passwords or PINs.

## Step 3 — Render: free web service (10 minutes)

1. Go to **render.com** → sign up with GitHub (or email). No card.
2. **New → Web Service** → connect the `expense-investment` repo.
   (Alternative: **New → Blueprint** and select the repo — `render.yaml`
   in this folder creates the same service automatically.)
3. Settings:
   - **Name:** `expense-investment`
   - **Region:** Singapore (closest) or Frankfurt
   - **Branch:** `main`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** **Free**
4. **Environment variables** (Environment tab → Add):
   - `DATABASE_URL` = the Supabase session-pooler string from Step 1.5
   - `ADMIN_PIN` = choose the owner PIN (4–8 digits). This is the PIN
     that opens the hidden owner panel. There is no default and it is
     never stored in code — only here.
   - `NODE_ENV` = `production`
5. **Create Web Service**. The first deploy takes a few minutes.
   When it says **Live**, open the URL:
   `https://expense-investment.onrender.com`
   (Render gives this address free; it stays the same.)

Free-tier behaviour to expect:
- The service **sleeps after 15 minutes without traffic**. The first
  visit after sleep takes about 1 minute to wake up. That is normal.
- 750 free instance hours per month — one service fits easily.
- Tip: a free uptime monitor (e.g. UptimeRobot free plan) pinging
  `https://expense-investment.onrender.com/api/health` every 5 minutes
  keeps the service awake. This is normal monitoring.

## Step 3B — Vercel: free serverless hosting, NO card (10 minutes)
*(Use this instead of Step 3. Render now demands a card for the Free tier.)*

The app runs on Vercel as a serverless function (`api/index.js` — the
same Express app as `server.js`; sessions, price cache, blocks and audit
data all live in Postgres, so nothing is lost when Vercel freezes a
container). No code change is needed beyond what is already in the repo.

1. Go to **vercel.com** → sign up with GitHub (no card). Import the
   `expense-investment` repo.
2. Vercel auto-detects Node.js. **Framework Preset MUST be `Other` —
   never `Express`.** With the Express preset, Vercel's zero-config
   detection looks for a file named `app.js`, `index.js` or `server.js`
   (at the root or under `src/`) that imports Express and builds it as
   a second, root (`/index`) serverless function — which then claims
   `/` and crashes, because the file it finds does not default-export
   a server. (This happened on 6 Dec 2026: the old `src/app.js`
   factory was picked and every request to `/` returned 500
   `Invalid export found in module "/var/task/src/app.js"` while
   `/api/*` worked fine. The factory is therefore named
   `src/appFactory.js`, not `src/app.js`, so no file matches that
   detection pattern. If the preset is already `Express`, change it
   in Settings → General → Framework Preset → `Other` and redeploy.)
   Build Command: none needed, Output Directory: none needed.
3. **Environment variables** (before deploying):
   - `DATABASE_URL` = the Supabase **session-pooler** string from
     Step 1.5 (port 5432 — the direct string is IPv6-only and Vercel
     cannot reach it either)
   - `ADMIN_PIN` = choose the owner PIN (4–8 digits). No default;
     never stored in code — only here.
   - `NODE_ENV` = `production`
   - `SMTP_USER` + `SMTP_PASS` = **optional, for automatic email OTPs**
     (registration codes on the email channel + withdrawal member OTPs).
     Without them the app still works — codes appear in the owner panel
     and the owner forwards them by hand. To enable: use a Gmail
     address as `SMTP_USER`, and as `SMTP_PASS` a Gmail **app password**
     (NOT the Gmail login password): Google Account → Security →
     2-Step Verification → App passwords → create one for "Mail" →
     copy the 16-character code (no spaces). `SMTP_HOST` defaults to
     `smtp.gmail.com`, `SMTP_PORT` to `587`. SMS / WhatsApp codes stay
     owner-forward: automatic SMS/WhatsApp needs a paid gateway.
4. **Deploy**. Vercel gives a free `*.vercel.app` address, e.g.
   `https://expense-investment.vercel.app`.

Free-tier behaviour to expect:
- Serverless functions **cold-start** after a period without traffic
  (first request takes a few seconds — the schema check runs once per
  container, then warm requests are fast). That is normal.
- The in-memory per-IP rate limiter resets when a container is
  recycled; the database-backed protections (5 wrong PINs block the
  account + IP until the owner unblocks it) still apply on every
  request.
- Tip: a free uptime monitor (e.g. UptimeRobot free plan) pinging
  `https://<your-app>.vercel.app/api/health` every 5 minutes keeps the
  function warm.

## Step 4 — First use: create the root account (5 minutes)

1. Open the site URL from Step 3.
2. **Tap the title "Expense Investment" 5 times** (within a few
   seconds). The hidden owner panel opens.
3. Enter the `ADMIN_PIN` you set in Step 3.4.
4. **Create account**: Name `ABC`, your email, your mobile,
   a member PIN (4–8 digits), referral code `EXP-6CV2E3`.
   This is the root account. New members register with that code.
5. Done. Members can now register, verify (you forward their codes
   from the owner panel → Pending codes), and use the app.

If owner login says "Owner PIN is not set": the `ADMIN_PIN` variable
is missing in the host's Environment settings (Vercel → Settings →
Environment Variables, or Render → Environment). Add it, then redeploy
(a restart is needed for the new value).

To change the owner PIN later: edit `ADMIN_PIN` in the host's
Environment settings, then redeploy / restart.

## Step 5 — Optional: a free subdomain (instead of *.onrender.com)

The `*.onrender.com` address already works and costs $0. A free
subdomain is optional polish, not required.

**Option A (recommended, free, no card): eu.org + Cloudflare**
1. Request a name at **nic.eu.org** (e.g. `expense.eu.org`). It is a
   volunteer project: approval is manual and takes about 2 weeks.
   You bring your own DNS.
2. Create a free **Cloudflare** account (no card) → add the eu.org
   domain → in Cloudflare DNS add a **CNAME** record pointing to
   `expense-investment.onrender.com`.
3. In Render → your service → **Settings → Custom Domains** → add
   the eu.org name. Render issues the certificate automatically.

**Option B (instant, free, no card):** use the `*.onrender.com` URL
as-is. It is a real public address; nothing else is needed.

Notes: there is no free `*.com` domain in 2026 (Freenom's free .tk/.ml
era ended in 2024). Free options are subdomains under a shared parent
(eu.org, is-a.dev, DuckDNS). They work, but you never own the root
name. A paid `.com` (~Rs. 3,400/year) can replace it any time later.

## Step 6 — Backups (do this weekly)

Supabase free has no automatic point-in-time restore. Once a week:
Supabase dashboard → **Database → Backups** → download a backup, and
keep a copy somewhere safe. If the project ever pauses (7 days idle),
restore it from the dashboard — **Resume** — the data is kept.

## What is still NOT real (future steps, when the owner decides)

1. **Real SMS OTPs.** This build shows registration verification codes in
   the owner panel; the owner forwards them (codes on the email channel
   are emailed automatically when SMTP is set). Withdrawal approvals need
   no code at all — one tap in the owner panel. For codes to arrive on
   the owner's JazzCash mobile number by SMS automatically, a paid SMS
   gateway must be added (e.g. Twilio or a Pakistani SMS provider) and
   wired into `src/routes.js` (`register` / `resend-code` / `withdraw`).
2. **Real one-click payouts.** The one-click approval marks a
   withdrawal as Sent with a receipt. Moving real rupees to JazzCash /
   Easypaisa with one click needs a **merchant payout account** with
   JazzCash / Easypaisa plus a funded wallet, and its API wired into
   `POST /api/owner/approve-withdrawal`. Until then, the owner sends
   the money manually after tapping approve.
3. **Always-on hosting.** Free tiers sleep/pause (see above). Paid
   hosting (Render Starter ~$7/month, Supabase Pro $25/month) removes
   that, when the owner decides to pay.
