# Renter charges ledger

Admin-only record of account for incidental charges billed to renters (tolls, fuel, fees, damage) and every card
attempt for them. Migration 0031. Owners and managers never see it.

## Where

- Portal page: `/admin/renter-charges/` (admin session). List with filters (renter, car, booking, status) and
  totals (billed, paid, open, waived), and a detail view per charge (`?id=<n>`) with its card attempts.
- Booking links: each booking on `/admin/reconciliation/` and each trip on an admin car page links to
  `/admin/renter-charges/?booking=<booking id>`.
- Admin API: `/api/portal/admin/renter-charges` (GET list, POST create), `/:id` (GET, PATCH status),
  `/:id/attempts` (GET, POST). Owner, manager and dual-role non-admin sessions get 403 `not_admin`; no session 401.
- Team API (Helm): `/api/portal/team/renter-charges` with the same routes. The **full team token** reaches every
  route. The **expense token** (Helm's token) may create a charge (POST), log a card attempt (POST `/:id/attempts`)
  and read (GET list, GET `/:id`, GET `/:id/attempts`). Waive and reopen (PATCH `/:id`) answer 403
  `renter_charge_status_scope` to the expense token; they stay full-token or admin only. The read and payout tokens
  get 403 on every renter-charge route (`renter_charges_scope` / `payout_token_scope`). No new secret.
- MCP tools (tools/car-connector-mcp): `panam_list_renter_charges`, `panam_get_renter_charge`,
  `panam_create_renter_charge`, `panam_update_renter_charge_status`, `panam_log_renter_charge_attempt`.

## Data

`renter_charges`: renter, platform (wheelbase/turo/direct), booking_id (required unless direct), car_id (FK cars),
type (toll/fuel/fee/damage/other), description, amount_cents (before tax), tax_cents, status, status_note,
evidence_json (object: SunPass transaction ids, toll lines with plaza/date/time, estimate-basis text, screenshot
refs), created_by, updated_by, created_at, updated_at. One row per card charge request at the platform; the
itemized lines go in the evidence.

`renter_charge_attempts`: charge_id, attempted_at, card_brand (visa/mastercard/amex/discover/other), card_last4
(CHECK: exactly 4 digits), amount_cents, result (success/declined/error), error, created_by, created_at. There is no
other card column.

Full card numbers: every text field, every string in the evidence and every attempt field is refused (400) when it
holds 13 to 19 digits in a row (spaces or dashes between digits allowed). The MCP client refuses them before sending.

**SunPass exemption (only one):** a SunPass transaction id may be 13 or more digits, so it is allowed in the
evidence under the top-level key `sunpass_txn_id` only. Its format: a string of 1 to 24 ASCII digits, or a non-empty list of such
strings (one per toll). It must be text, not a JSON number. Spaces, dashes, letters, an empty string, an empty list,
more than 24 digits and objects are refused with 400 (`evidence.sunpass_txn_id`). The same key nested deeper in the evidence (for
example inside `tolls[]`), any other evidence key (for example `sunpassTransactionIds`), the description, the renter, the booking id and
every attempt field keep the 13 to 19 digit guard. The MCP client (`panam_create_renter_charge`) applies the same rule before sending.

## Status model

| status | meaning |
|---|---|
| open | money still due: no attempt yet, a partial payment, or the latest attempt succeeded but did not cover the total |
| paid | successful attempts add up to amount + tax |
| failed | money still due and the latest attempt was declined or errored |
| waived | set by hand; no attempts accepted; reopen (status open) recomputes from the attempts |

open, paid and failed are derived from the attempts on every attempt write (one D1 batch with the attempt). Only
waived, and reopening a waived charge, is set directly. A successful attempt above the balance due is refused
(422 `amount_exceeds_balance`); an attempt on a paid or waived charge is refused (409).

Writes are recorded on the rows themselves (created_by / updated_by = agent name or `admin:<id>`, and the attempts
table is append-only). They are not in `team_write_log`, whose action CHECK would need another table rebuild.

## Go-live (Phase B, after Grok's gate)

1. D1 Time Travel bookmark of `panamerica-portal` and a SQL export.
2. `wrangler d1 execute panamerica-portal --remote --file migrations/0031_renter_charges.sql` from a fresh clone at
   the merge SHA. Verify both tables and the five indexes exist.
3. `npm ci && npm run build`, out/ checks, then `npm run deploy -- --commit-hash <merge sha>` from the repo root.
4. Backfill: fill a copy of `scripts/renter-charges/backfill.template.sql` **outside the repo** (renter names and
   booking ids are never committed), run its CHECK query, then apply it with `wrangler d1 execute --remote --file`.

Until 0031 is applied the routes answer 409 `migration_pending`.

## Rollback

Nothing else references these tables, so either restore the pre-0031 D1 Time Travel bookmark, or run
`DROP TABLE renter_charge_attempts; DROP TABLE renter_charges;` and redeploy the previous commit (the routes then
answer 409 `migration_pending`; nothing else changes).
