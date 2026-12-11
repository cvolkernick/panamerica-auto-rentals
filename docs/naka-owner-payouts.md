# Naka owner payouts (payout token) and the ops payout token

Chris's Monday rule: Naka reads what Chris's owner account is owed for his cars, moves exactly that amount
from Fleet to Main in X Money, then logs it as an owner payout in the portal. This is the backend for it.
No visible UI.

## What it is

Two team routes, usable only with a dedicated **payout token**, and only for the owner ids listed in
`lib/portal/team-payout-scope.ts` (Chris's own owner row, `owners.id` 6):

| Method | Path | Does |
|--------|------|------|
| GET | `/api/portal/team/owners/:id/fleet-statement[?month=YYYY-MM]` | Reads the owner's pooled fleet statement (the same `fleetStatement()` the admin and owner views use). Returns `amountDueCents`, `balanceCents`, the payouts (each with its `reference`) and `as_of`. No cars, plates, VINs, names or emails. |
| POST | `/api/portal/team/owners/:id/payouts` | Records one owner payout, like the admin owner-payout route (same validation, stored on the owner's lowest-id car, tagged with the owner), plus a required unique `reference`. |

`amountDueCents` is `max(0, balanceCents)`: net to date, minus payouts through the month, plus owner
repayments. The month defaults to the current month (America/New_York).

### POST body

```json
{ "periodMonth": "YYYY-MM", "paidDate": "YYYY-MM-DD", "amountCents": 0, "reference": "<X Money transaction id>", "note": "optional, 80 chars max" }
```

- `periodMonth`: this month or earlier, not before the owner's ledger start. `paidDate`: a real date, not before
  the ledger start. `amountCents`: a positive whole number, **at most the owner's current `amountDueCents` for
  `periodMonth`** (see "Amount cap" below). `note`: same rules as the admin note (80 characters,
  no emails, no long digit runs). Unknown fields are refused.
- `reference`: **required**. The X Money transaction id. Printable ASCII, no spaces, 1 to 256 characters. The
  note's 80-character and digit-run limits do not apply to it. It is case-sensitive and trimmed.
- A reference can be used once, across all owners. A repeat answers `409 {"error":"conflict","reason":"duplicate_reference"}`
  (with `existingPayoutId` when it is this owner's) and saves nothing. The guarantee is a unique index on
  `payouts.reference` (migration 0030); the route also checks first so the common case is a clean 409.
- `201 {"payout": {id, periodMonth, paidDate, amountCents, note, createdAt, reference}, "writeLogId": n}`.
- The payout and its `team_write_log` row (`action: owner_payout.create`, the `X-Agent-Name`, car id of the anchor
  car, entity id = payout id, `after_json` with the owner id, fields and reference) are one D1 batch: a payout never
  lands unlogged.

### Amount cap

`amountCents` can never be more than what the owner is currently owed for the payout's `periodMonth`. The cap is the
`amountDueCents` that `GET /owners/:id/fleet-statement?month=<periodMonth>` returns, computed by the same
`fleetStatement()` (net to date, minus payouts through the month, plus owner repayments, floored at zero). So after a
partial payout, the next POST can record at most the remainder.

- More than that: `422 {"error":"amount_exceeds_due", amountCents, amountDueCents}`. Nothing is saved and no
  write-log row is added.
- Zero or negative: `422 {"error":"invalid_amount"}`. Nothing is saved and no write-log row is added.
- Equal to the amount due is allowed.
- The duplicate-reference check runs before the cap, so a retry of a payout that already landed is still the plain
  `409 duplicate_reference`, even though the amount due is now lower.
- Other malformed amounts (a fraction, text) stay `400 validation`.

The cap is checked just before the insert, not inside the insert, so two POSTs sent at the same moment could both
pass it. Naka sends one payout at a time.

Other answers: `400 validation` (field errors), `409 period_closed` (the owner's books are closed through that
month), `409 migration_pending` (0030 not applied; nothing saved), `404 not_found` (any owner id that is not
allow-listed, identical to an owner that does not exist), `403`, `401`, `400 agent_name_required`.

## Ops payout token (Helm, any owner)

A second, separate token covers the same two routes for **any owner**, so Helm can read a statement and log a payout
for an owner other than owner 6 (for example a partner owner paid by hand). Naka's setup above is not touched: the
payout token, `TEAM_PAYOUT_OWNER_IDS = [6]`, the routes, the answers and the MCP tool names are exactly as before.

- **Secret.** `PORTAL_TEAM_OPS_PAYOUT_TOKEN`, its own Pages secret (32+ characters). If it is unset, shorter than
  32 characters, or equal to any other team token (`PORTAL_TEAM_TOKEN`, `PORTAL_TEAM_READ_TOKEN`,
  `PORTAL_TEAM_EXPENSE_TOKEN`, `PORTAL_TEAM_PAYOUT_TOKEN`), it never matches as the ops token (fail closed). The payout
  token never looks at it, so a typo here cannot change what Naka's token does.
- **Scope.** `GET /whoami` reports `"tokenScope":"ops_payout"`. It can call `GET /whoami`,
  `GET /owners/:id/fleet-statement[?month=YYYY-MM]` and `POST /owners/:id/payouts`, and nothing else; every other
  route answers `403 payout_token_scope` before any D1 read or log row. The full, read and expense tokens still get
  `403 payout_token_only` on the two owner routes, and no team token opens `/api/portal/admin/*`.
- **Which owners ("active").** The `owners` table has no status column (no active, disabled, archived or deleted
  flag; only `is_admin`, `owner_role` and the public-name columns), so there is nothing to filter on. The ops token
  works for every owner row that exists in D1, using the same `getOwnerById` lookup as the payout token. An id with no
  owner row answers `404 not_found` (same body as the payout token's non-allow-listed answer). An owner row with no
  cars reads as an empty statement (amount due 0) and a POST answers `400 validation` ("no cars to record a payout
  against"); retired cars still count, so an owner whose cars were all retired can still be paid what is owed. The cap
  below is what keeps a payout from exceeding what the books say the owner is owed.
- **Guards, identical to the payout token** (same code path, `handleTeamOwnerRoute`): required unique `reference`
  (`409 duplicate_reference`, unique across all owners), `amountCents` at most the current `amountDueCents`
  (`422 amount_exceeds_due`), `422 invalid_amount`, `409 period_closed`, `409 migration_pending`, and one D1 batch for
  the payout plus its `team_write_log` row (`owner_payout.create` with `X-Agent-Name`).
- **Token file (recommended):** `~/.config/panam-car-connector/ops-payout-token`, mode 600, only the token. Not Naka's
  `payout-token` file and not the full team token file.
- **MCP:** keep `PANAM_TEAM_TOKEN_FILE` on the normal team token and add `PANAM_PAYOUT_TOKEN_FILE=~/.config/panam-car-connector/ops-payout-token`.
  `panam_get_owner_balance` and `panam_record_owner_payout` then use the ops token file and every other tool keeps the
  team token, in one session. See `tools/car-connector-mcp/README.md`.

## Scope: how it is enforced

- **Token.** `PORTAL_TEAM_PAYOUT_TOKEN` is its own Pages secret (32+ characters, never equal to another team
  token, otherwise it never matches). It can call `GET /whoami`, the GET above and the POST above. Everything
  else answers `403 payout_token_scope` before any D1 read or log row. The full, read and expense tokens
  get `403 payout_token_only` on the two owner routes, so the existing tokens cannot pay anyone. No team token
  opens `/api/portal/admin/*`.
- **Owner.** The allow-list is checked-in config (`TEAM_PAYOUT_OWNER_IDS` in `lib/portal/team-payout-scope.ts`),
  not an env var: the token holder or a stray env change cannot widen it, a change is a reviewed PR and a
  deploy, and an owner id is not secret. An empty list fails closed. No owner name or email is in the repo.
- `X-Agent-Name` is required and self-asserted. It labels the write log and is never used for authorization.

## How Naka calls it

Base URL `https://www.panamericafleet.com`. Token in a file, never pasted into chat, logs or an env dump.

- **Token file path (recommended):** `~/.config/panam-car-connector/payout-token` on the machine Naka runs on,
  mode 600, containing only the token. Naka's own file; do not reuse the full team token file.
- **Headers:** `Authorization: Bearer <contents of the token file>` and `X-Agent-Name: Naka`.

```sh
TOKEN_FILE=~/.config/panam-car-connector/payout-token
BASE=https://www.panamericafleet.com/api/portal/team

# 0. Check which token this is (expect "tokenScope":"payout")
curl -sS "$BASE/whoami" -H "Authorization: Bearer $(cat $TOKEN_FILE)" -H "X-Agent-Name: Naka"

# 1. What is owed (owner id 6, current month)
curl -sS "$BASE/owners/6/fleet-statement" -H "Authorization: Bearer $(cat $TOKEN_FILE)" -H "X-Agent-Name: Naka"
#    -> read amountDueCents. Move exactly that amount Fleet -> Main in X Money. Note the transaction id.

# 2. Log it, with the X Money transaction id as the reference
curl -sS -X POST "$BASE/owners/6/payouts" \
  -H "Authorization: Bearer $(cat $TOKEN_FILE)" -H "X-Agent-Name: Naka" -H "Content-Type: application/json" \
  -d '{"periodMonth":"YYYY-MM","paidDate":"YYYY-MM-DD","amountCents":<amountDueCents>,"reference":"<X Money txn id>"}'
```

Run the POST only after the transfer settled, and only once per transfer. If the POST times out, GET the
statement and look for the reference in `payouts` before retrying; a retry with the same reference is safe (409,
nothing saved).

**Through the MCP** (`tools/car-connector-mcp`): point `PANAM_TEAM_TOKEN_FILE` at the payout token file and set
`PANAM_AGENT_NAME=Naka`. Tools: `panam_get_owner_balance(owner_id, month?)` and
`panam_record_owner_payout(owner_id, period_month, paid_date, amount_cents, reference, note?)`. A session
with the payout token can use only these two tools and `GET /whoami`; the other tools answer 403.

## Go-live for the ops payout token (not done by the PR)

No D1 migration: 0030 is already applied in production, and the ops token adds no table or column.

1. Create the secret `PORTAL_TEAM_OPS_PAYOUT_TOKEN` on the `panamerica-site` Pages project (production): a new random
   value of 32+ characters that differs from all four existing team tokens. Put the same value in Helm's file
   `~/.config/panam-car-connector/ops-payout-token` (mode 600). Neither value goes into chat, a ticket, a PR or a log.
   Do **not** touch `PORTAL_TEAM_PAYOUT_TOKEN` or Naka's `payout-token` file.
2. After Grok merges: fresh clone of `main`, `npm ci`, `npm run build`, snapshot, then the guarded
   `npm run deploy -- --commit-hash <sha>` from the repo root (the log must show "Uploading Functions bundle"). Pages
   secrets only apply to a new deployment. Do not deploy inside Naka's Monday window (9:00-9:59 AM ET).
3. Check: `GET /whoami` with the ops token reports `"tokenScope":"ops_payout"`; `GET /owners/6/fleet-statement` and
   `GET /owners/<another owner id>/fleet-statement` are 200; `GET /owners/99999/fleet-statement` is 404; `GET /cars` is
   403 `payout_token_scope`; the full token on an owner route is 403 `payout_token_only`. Naka's payout token still
   reports `"tokenScope":"payout"`, reads owner 6 (200) and gets 404 on any other owner.
4. The first real POST is a Helm payout for a known-owed amount, or a Grok-approved test amount. Rollback: delete the
   secret (or redeploy the previous deployment); Naka's flow is unaffected either way.

## Go-live (not done by the PR)

1. D1 Time Travel bookmark, then `npx wrangler d1 execute panamerica-portal --remote --file migrations/0030_owner_payout_reference.sql`
   (run from the repo root; do not use `migrations apply`). The migration adds `payouts.reference`, a partial
   unique index, and rebuilds `team_write_log` (same columns, rows and ids kept) so it accepts `owner_payout.create`.
   Before it is applied the POST answers `409 migration_pending` and the GET still works.
2. Create the secret: `PORTAL_TEAM_PAYOUT_TOKEN` on the `panamerica-site` Pages project, a new random value of 32+
   characters that differs from the other three team tokens. Put the same value in Naka's token file (mode 600).
   Neither value goes into chat, a ticket, a PR or a log.
3. Deploy `main` through the guarded `npm run deploy -- --commit-hash <sha>` from the repo root. Pages secrets
   only apply to a new deployment.
4. Check: `GET /whoami` with the payout token reports `"tokenScope":"payout"`; `GET /owners/6/fleet-statement` is 200;
   `GET /owners/2/fleet-statement` is 404; the full token on `/owners/6/fleet-statement` is 403; no token is 401.
   The first real POST is Naka's Monday run (or a Grok-approved test amount).
