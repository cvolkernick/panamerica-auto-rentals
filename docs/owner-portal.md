# Owner portal setup

This is the one-time setup for the signed-in owner portal. Nothing in this file has been applied to Cloudflare. Do not run these commands as part of a normal site edit, and do not commit database ids, tokens, passwords, or password hashes.

The public site stays a Next.js static export (`output: 'export'`, `trailingSlash: true`). `/owner/` and `/admin/` are static shells that fetch JSON from Pages Functions under `/api/portal/*`. Booking on `/fleet` is unchanged.

## What this slice is

- One owner is seeded: **Panamerica Auto Rentals**, `panamerica.cars@gmail.com`, stored as admin.
- That person signs in with an email and password on `/owner/` and `/admin/`. There is no Cloudflare Access app and no Zero Trust.
- `/owner/` lists that owner's cars (year, make, model, color, plate, VIN). `/owner/account/` is the account page: optional phone, SMS opt-in (default off), public name, W-9, purchase price, VIN and statements. Managers use the same phone and SMS controls on `/manager/`; admins use them on `/admin/`. Migration `0056_account_phone_sms.sql` adds the columns and is applied by hand, never from a deploy.
- `/admin/` lists owners, adds and edits owners, and adds, edits, deletes, and assigns cars. Each car has a page at `/admin/cars/<plate>` (or `/admin/cars/id-<id>` when the plate is blank) with the car, its owner, and the ledger.
- Every owner car query is `WHERE owner_id = <the signed-in owner>`. Admin routes require admin.
- These URLs are not in the nav, footer, or sitemap. Pages send `noindex`. The login form is the signed-out state of those same pages.
- The header has one **Sign in** link (right of Cyber Fleet) to `/sign-in/` (noindex, not in the sitemap, disallowed in robots). It uses the same login API and form. After sign-in, or straight away when already signed in, it routes by the roles from `/api/portal/session`: admin goes to `/admin/`; an account with one portal goes there; an owner who is also a manager picks one. Each portal shows a small switcher when the account has more than one role. Destinations are the fixed list in `lib/portal/destinations.ts` (a future role is one more entry there). There is no sign-up: a bad email or password, including someone who has no account (a renter), gets the same generic message, and the page points renters to `/fleet/`. `/owner/`, `/manager/`, `/admin/` and the invite links work as before.

## What is not in this slice

Team accounts, owner-facing balances, miles, booking changes, and self-serve signup. An admin can store another owner row and create a one-time invite link so that owner can set a password. An admin can also record a per-car ledger. Owners do not see that ledger. Do not add other owners as part of this setup.

## Auth

Pages Functions under `/api/portal` check a server-side session row in D1. The browser holds only an HttpOnly cookie named `__Host-portal_session` (`Secure`, `SameSite=Lax`, `Path=/`, no `Domain`). `__Host-` cannot be shared across hosts, so `/owner`, `/admin`, and `/api/portal` on `panamericafleet.com` redirect to `https://www.panamericafleet.com` with status 308. Public pages are not redirected by that rule.

The browser runs Argon2id in WebAssembly (`m=19456`, `t=2`, `p=1`). The salt is SHA-256 of a fixed site prefix plus the normalized email, so the server does not look up a salt and a salt list cannot show which emails exist. The browser sends that 32-byte result. The Worker stores HMAC-SHA256 of it, keyed with the `PORTAL_PEPPER` secret, and compares the HMAC in constant time. The Worker does not run Argon2id, bcrypt, or PBKDF2. The database never stores the password or the raw derived key.

Login and logout live at `/api/portal/login` and `/api/portal/logout`. Logout deletes the session row. A new login rotates the session id. Sessions expire after 7 days. State-changing requests must come from the same origin and send the CSRF token returned by login and by `/api/portal/session`.

Unknown emails and wrong passwords get the same `invalid_credentials` response. Only failed logins count, and a request that is already limited is not counted again. The tight limit is one email plus one IPv4 address, or one email plus one IPv6 /64. One IPv6 /48 is also limited to 60 failed logins in 15 minutes, so rotating /64s inside that network cannot keep guessing. A different /48 can still sign in. The higher email-wide cap applies only to a network that already has a few recent failures, so a clean network can still sign in. A browser that signed in before keeps a device cookie that skips that email-wide cap. `*.pages.dev` cannot log in and cannot use a session cookie.

`public/_routes.json` invokes Functions only for `/owner`, `/owner/*`, `/manager`, `/manager/*`, `/admin`, `/admin/*`, `/api/portal/*`, `/sign-in`, and `/sign-in/*` (so the apex redirects `/sign-in/` to www like the portals). It excludes `/admin/cars/*` so the `_redirects` rule `/admin/cars/*  /admin/cars/  200` can serve one static shell for every plate. The shell reads the plate from the browser path. On the apex host that shell sends the browser to `www`, because `_redirects` cannot vary by hostname. Public pages, including `/` and `/fleet`, are served as static files. The `/plans` rules stay exact 301s above that splat.

`owners.is_admin` marks an admin. The seeded row is admin. `ADMIN_EMAILS` (comma-separated) also grants admin for an email that already has an owners row. It does not create a login by itself.

`PORTAL_DEV_AUTH` is the local bypass. It works only when the value is exactly `1`, and only off the live hosts. `www.panamericafleet.com`, `panamericafleet.com`, and `*.pages.dev` ignore it. Leave it unset on the Pages project. Production config in this repo does not turn it on.

An admin on `/admin/` can create an invite link for an owner. The link is `https://www.panamericafleet.com/owner/invite/?t=...`. It works once, expires after 72 hours, and replaces any unused link for that owner. The browser derives the key the same way as sign-in. The server stores only the SHA-256 of the token and the pepper HMAC of the derived key. The raw token and the password are not stored and are not logged.

## 1. Create the D1 database

From the repo, when you are ready:

```bash
npx wrangler d1 create panamerica-portal
```

Copy the database id into the Pages binding in the next steps. Do not commit it.

## 2. Apply the migrations

```bash
npx wrangler d1 execute panamerica-portal --remote --file=migrations/0001_init.sql
npx wrangler d1 execute panamerica-portal --remote --file=migrations/0002_auth.sql
npx wrangler d1 execute panamerica-portal --remote --file=migrations/0003_owner_invites.sql
npx wrangler d1 execute panamerica-portal --remote --file=migrations/0004_car_ledger.sql
npx wrangler d1 execute panamerica-portal --remote --file=migrations/0005_trips_expenses.sql
npx wrangler d1 execute panamerica-portal --remote --file=migrations/0006_payouts.sql
```

`0001` creates `owners` and `cars` and inserts only the Panamerica owner. It does not insert cars. `0002` adds `password_hash`, `sessions`, and `login_attempts`. It does not set a password. `0003` adds `owner_invites` and does not insert a token. `0004` adds `car_ledger` and does not insert entries. `0005` adds trip import tables and expenses. It does not insert trips. Run each file once. Running one again fails on the existing tables, which is what you want. If `0001` through `0004` were already applied, run only `0005`. Apply `0005` only after the money change is approved, and do it by hand. Do not apply it from a deploy, and do not apply it while the implementation pull request is still open. `0006` adds `payouts` (owner payout records, no bank or account details) and inserts nothing. Apply it by hand after the statement change is approved and before that code is deployed: the statement and car-delete routes read `payouts`.

## 3. Bind D1 on the Pages project

The Pages project must build this repo (`npm run build`) with output directory `out`, and the deploy must start from the project root so the `/functions` directory is included. Uploading only the `out` folder leaves the API out.

In the Cloudflare dashboard: Workers & Pages → the site project → Settings → Functions → D1 database bindings.

| Variable name | Database |
| --- | --- |
| `DB` | `panamerica-portal` |

The name has to be `DB`.

## 4. Set the pepper

Generate a pepper on a trusted machine and paste it into the Pages project as an encrypted environment variable named `PORTAL_PEPPER`. Use at least 32 characters. Do not commit it, and do not put it in this file.

```bash
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Workers & Pages → the site project → Settings → Environment variables → Production → `PORTAL_PEPPER`. Redeploy so Functions can read it. Login and the setup route do nothing useful until this secret exists.

## 5. Set the first password

Do this after the functions are deployed and `PORTAL_PEPPER` is set. The password is typed only into stdin. It does not go in git, in this file, in a migration, or on a command line.

Set `PORTAL_SETUP_TOKEN` on the Pages project to a long random string (32 characters or more). Leave `PORTAL_DEV_AUTH` unset. Redeploy so the function can see the token. Then, from a trusted machine, `read -s` takes the password without echoing it. The script turns that stdin into the derived key. curl reads the JSON from its own stdin with `--data @-`, so the password is not a command-line argument:

```bash
read -s -p "Password: " PORTAL_PASSWORD
printf '%s' "$PORTAL_PASSWORD" | npx tsx scripts/portal-setup-body.mts panamerica.cars@gmail.com \
  | curl -sS -X POST https://www.panamericafleet.com/api/portal/setup-password \
      -H "content-type: application/json" \
      -H "x-portal-setup-token: $PORTAL_SETUP_TOKEN" \
      --data @-
unset PORTAL_PASSWORD
```

Running the script on its own in a terminal also prompts for the password and does not echo it.

A success response is `{"ok":true}`. The response does not include the password, the derived key, or the HMAC. Remove `PORTAL_SETUP_TOKEN` from the Pages project when you are done and redeploy. While it is unset, that route responds as not found. Leave `PORTAL_PEPPER` in place. Login needs it.

## 6. Pages environment variables

Workers & Pages → the site project → Settings → Environment variables. Set them for Production. Do not set the dev bypass.

| Name | Value |
| --- | --- |
| `ADMIN_EMAILS` | Optional. `panamerica.cars@gmail.com` is already admin from the seed. |
| `PORTAL_PEPPER` | The HMAC pepper from step 4. Leave it set. |
| `PORTAL_SETUP_TOKEN` | Only while you are setting the first password. Then unset it. |
| `W9_ENCRYPTION_KEY` | Encrypted secret. 32 random bytes, base64. Encrypts stored W-9s. Separate from `PORTAL_PEPPER`. See [w9.md](w9.md). |
| `PORTAL_DEV_AUTH` | Leave unset. |
| `PORTAL_DEV_EMAIL` | Leave unset. |

Do not create an Access application. The portal does not read an Access team domain or an Access audience tag.

Redeploy from the project root after the binding and variables exist so Functions can see them. That deploy is a separate step from this repo change. Do it when you want the portal live.

Confirm in a private window:

- `https://www.panamericafleet.com/owner/` shows the email and password form.
- `https://www.panamericafleet.com/fleet/` does not.
- `https://panamericafleet.com/owner/` redirects to the www owner page.
- `https://panamericafleet.com/fleet/` is unchanged from the existing public routing.

## 7. Local preview

`npm run dev` serves the static shells only. Pages Functions do not run inside `next dev`. For a local API, use Wrangler against a local D1 and a gitignored `.dev.vars`:

```bash
npx wrangler d1 execute panamerica-portal --local --file=migrations/0001_init.sql
npx wrangler d1 execute panamerica-portal --local --file=migrations/0002_auth.sql
npx wrangler d1 execute panamerica-portal --local --file=migrations/0003_owner_invites.sql
npx wrangler d1 execute panamerica-portal --local --file=migrations/0004_car_ledger.sql
npx wrangler d1 execute panamerica-portal --local --file=migrations/0005_trips_expenses.sql
npx wrangler d1 execute panamerica-portal --local --file=migrations/0006_payouts.sql
```

`.dev.vars` (do not commit):

```bash
PORTAL_DEV_AUTH=1
PORTAL_DEV_EMAIL=panamerica.cars@gmail.com
```

Then, after `npm run build`:

```bash
npx wrangler pages dev out --d1 DB=<database id from step 1>
```

Use `127.0.0.1`. The bypass does nothing on `pages.dev` or `panamericafleet.com`. To try the real form locally, leave the bypass unset, set `PORTAL_PEPPER` in `.dev.vars`, and set the password the same way as step 5. Do not put that password or pepper in the repo.

## Checks

```bash
npm test
npm run build
```

`npm test` covers login, bad credentials, unknown emails, unauthenticated 401s, rate limits, owner isolation, admin gates, the dev bypass staying off, pages.dev rejection, the setup token, VIN and year validation, admin create / edit / delete, the admin car ledger, and admin lookup by plate.

`npm run build` still writes `out/owner`, `out/admin`, `out/admin/cars`, and `out/admin/imports`.
