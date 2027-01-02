# Team connector API (`/api/portal/team`)

Server side of the car connector MCP (`tools/car-connector-mcp`). See that README for tools.

- Auth: `Authorization: Bearer <PORTAL_TEAM_TOKEN>` (Pages secret, 32+ chars; unset = 404)
  and `X-Agent-Name` (1-80 chars, percent-encoded). Cookie sessions never reach these
  routes, and the token never opens `/api/portal/admin/*`.
- Read-only token (optional): `Authorization: Bearer <PORTAL_TEAM_READ_TOKEN>` (Pages secret,
  32+ chars). It opens every `GET` route below. Any other method answers
  `403 {"error":"read_only_token"}` before any D1 read or `team_write_log` row. Unset, empty
  or short means it never matches (a blank Bearer is a 401). Both tokens are compared in
  constant time on every request. The full token is unchanged, and the API still needs
  `PORTAL_TEAM_TOKEN` set to be enabled at all. `/whoami` reports `tokenScope`
  (`full` or `read`) and the matching `scope` list.
- Payout token (optional, Naka only, its own Pages secret `PORTAL_TEAM_PAYOUT_TOKEN`, 32+ chars, never equal to another team token): reads one allow-listed owner's fleet statement and records that owner's payout, and nothing else. `/whoami` reports `tokenScope: "payout"`. See [naka-owner-payouts.md](./naka-owner-payouts.md). The other three tokens get `403 payout_token_only` on those two routes.
- Ops payout token (optional, Helm only, its own Pages secret `PORTAL_TEAM_OPS_PAYOUT_TOKEN`, 32+ chars, never equal to any other team token; if it collides it never matches): the same two owner routes plus `/whoami`, and nothing else, but for **any owner row in D1** (the `owners` table has no status column) instead of only the allow-listed ids. Same 422 amount cap, 409 duplicate-reference and period guards. `/whoami` reports `tokenScope: "ops_payout"`. Recommended token file `~/.config/panam-car-connector/ops-payout-token` (mode 600), loaded by the MCP through `PANAM_PAYOUT_TOKEN_FILE`. It does not change the payout token. See [naka-owner-payouts.md](./naka-owner-payouts.md#ops-payout-token-helm-any-owner).
- Expense token (optional, **create-only**): `Authorization: Bearer <PORTAL_TEAM_EXPENSE_TOKEN>`
  (its own Pages secret, 32+ chars, never equal to another team token). See "Expense token and
  approval" below. `/whoami` reports `tokenScope: "expense"`.
- `X-Agent-Name` is self-asserted: a label for the write log, never an authorization input.
- **`X-Agent-Name` is required on every request, GETs included.** Missing, empty, over 80
  chars or containing control characters → `400 {"error":"agent_name_required"}`. This check runs after
  the token check (401) and the read-only check (403). The server reads `x-agent-name`
  (case-insensitive) and percent-decodes it, so send non-ASCII names percent-encoded, e.g.
  `X-Agent-Name: Helm%20%C2%B7%20Fleet%20Ops`. Direct-call example (placeholder token):
  `curl -H "Authorization: Bearer <TOKEN>" -H "X-Agent-Name: YourAgentName" https://www.panamericafleet.com/api/portal/team/whoami`.
  More in `tools/car-connector-mcp/README.md` ("Calling the API directly").
- Every write and its `team_write_log` row (migration 0007: agent name, action, car id,
  entity id, before/after JSON) run in one D1 batch, so a write never lands unlogged.
  Car JSON (reads and log) carries `ownerId` only: no owner name or email.
- Per-entry cap: 5,000,000 cents ($50,000) on expense amounts and every income field
  (`MAX_ENTRY_CENTS`).
- Commission expense rows are admin-only: the connector cannot create, edit,
  recategorize, or delete them.
- Basic per-isolate rate limit: 120 requests/min per client IP, and 10 bad-token
  attempts/min lock that IP out for the rest of the window (429).
- An admin car delete is refused with `car_has_connector_history` once the connector
  has written to that car (the log keeps a foreign key to the car).

| Method | Path | Notes |
|--------|------|-------|
| GET | `/whoami` | agent name, `tokenScope` (`full`/`read`) and scope list |
| GET | `/cars` | owner email removed |
| GET, PATCH | `/cars/:id` | PATCH: year, make, model, color, licensePlate, vin. No ownerId. No DELETE. |
| GET, POST | `/cars/:id/expenses` | `?month=YYYY-MM`. No `commission`; no emails or phone numbers in notes. |
| GET, PATCH, DELETE | `/cars/:id/expenses/:eid` | DELETE only for connector-created rows |
| GET, POST | `/cars/:id/income` | GET `?month=YYYY-MM` lists trips that count in that month and a `summary` of monthly totals (`tripCount`, `payoutCents`, `taxCents`, `incomeCents`). Wheelbase trips from November 1, 2026 with stored payments count in each deposit month; Turo and trips with no stored payments count in the month they end. POST adds manual income (platform `manual`): startDate, endDate, payoutCents (platform net payout), optional grossCents, platformFeesCents, taxCents |
| GET, PATCH, DELETE | `/cars/:id/income/:tid` | manual rows only; DELETE only for connector-created rows |
| GET | `/cars/:id/statement` | read-only; the fee, carry-forward and payout due come from `statement.ts` |
| GET, POST | `/expense-batches` | expense token only for POST: propose 1 to 20 expenses. Writes nothing. GET lists batches (any team token) |
| GET | `/expense-batches/:id` | batch status, exact entries and `summaryHash` (any team token) |
| POST | `/expense-batches/:id/commit` | expense token only: writes only the lines an admin approved, once (refused while any line is undecided). Body `{summaryHash}` |
| GET | `/write-log` | `?carId=&limit=` (max 200), newest first |
| GET | `/cars/:id/manager` | read-only; today's manager (America/New_York) or `null`, plus `owner_type`; 404 for an unknown car |
| GET | `/managers` | read-only; managers with id, name, active, and open assigned cars (no balances) |
| GET | `/managers/:id` | read-only; full or read token; one manager: id, name, active, balance owed |
| GET | `/managers/:id/ledger` | read-only; full or read token; `?from=&to=&limit=` entries with running balance owed and `truncated` |
| GET | `/managers/:id/payout-due` | read-only; full or read token; amount due, partials paid, last payout; same calc as the portal |
| GET | `/managers/assignments` | read-only; the same item for every car, in car-id order |
| GET | `/managers/:id/splits` | read-only; full or read token; dated split history (`rate` basis points, `effectiveDate`, `createdAt`, `actor`, `note`). `note` is always null. Expense token: `403 manager_money_scope`. Payout tokens: `403 payout_token_scope`. |
| POST | `/managers` | full token only: `{ name, email?, phone? }`. Same name rules as admin. Optional contact only. Does not create a login, invite, or send email, and does not set a split. |
| POST | `/managers/:id/assignments` | full token only: `{ car_id, start_date, end_date? }`. Same window rules as admin (`planAssignment`). The start date must be today (America/New_York) or later; backdating is admin-only (409 `backdate_not_allowed`). |
| PATCH | `/managers/:id/assignments/:assignmentId` | full token only: `{ end_date }` ends an open assignment today (America/New_York) or later. Backdating is admin-only (409 `backdate_not_allowed`). History is kept. |
| GET | `/managers/:id/assignments` | already exists: one manager's assignment history. |
| GET | `/business-financials` | read-only; full and read tokens only (scope `business_financials:read`). See [Business financials](#business-financials-read-only) |
| POST | `/business-expenses` | full token only: add one business operating expense. JSON, or multipart `data` + optional receipt `file`. |
| GET | `/business-expenses/:id` | full or read token: one business expense, same shape as create (`{ entry }`, including `receipt`). 404 if the id is unknown. |
| PATCH | `/business-expenses/:id` | full token only: any subset of `name`, `category`, `amountCents`, `entryDate`, `note`. Requires `If-Match` or `expectedUpdatedAt`. Stale: 409 with the current row. Writes `team_write_log`. |
| GET | `/review-items` | full or read token: `?status=open` (default), `dismissed`, `resolved`, or `all`. Optional `importId` and `carId`. Guest detail redacted like a trip import. |
| GET | `/review-items/:id` | full or read token: one review item. |
| POST | `/review-items/:id/dismiss` | full token only: `{note}` 10-500 characters. Stamps the review item dismissed. Does not change trips, payments, or payouts. |
| GET | `/business-expenses/:id/receipt` | full or read token: the receipt file. |
| PUT, DELETE | `/business-expenses/:id/receipt` | full token only: attach, replace, or remove the receipt. The expense stays. |

### Manager setup (full token)

`POST /managers` creates a `managers` row with the admin name rules (1 to 80 characters, no email or phone in the name). Optional `email` and `phone` are stored as contact only (`contact_email`, `contact_phone`, migration 0059) and use the same email and phone checks as the portal. The route does not insert an `owners` login, does not create an invite, does not send email, and does not insert a `manager_share_rates` row. A split in the body is refused. Until an admin sets the first share rate, assignment is refused, same as admin.

`POST /managers/:id/assignments` uses `planAssignment`, the first-rate floor, and the retired-car check from the admin car-manager route. A start on or before the current manager's start is refused. A later start closes the current window, same as admin reassignment. Optional `end_date` is exclusive and must be after `start_date`. `PATCH .../assignments/:assignmentId` with `{ end_date }` closes an open window, the same close admin unassign uses.

On all team-token manager assignment routes, a start date or end date before today in America/New_York is refused with `409 backdate_not_allowed`, and nothing is written. This includes `POST /managers/:id/assignments`, `PATCH /managers/:id/assignments/:assignmentId`, and the earlier `POST` and `DELETE /cars/:id/manager` routes. Today itself and future dates are allowed. Backdating is admin-only.

Accrual is computed from assignment windows when a statement, ledger, or payout-due is read. Trips whose start date falls in the new window earn the manager's existing split. Owner car statements and owner payouts do not change: manager share is the company's cost, not an owner deduction. Already-recorded manager payouts are not rewritten.

Each write and its `team_write_log` row are one D1 batch. Actions: `manager.create` (car_id null), `manager_assignment.create`, `manager_assignment.end`. Migration 0058 rebuilds `team_write_log` for those actions. Apply 0058 and 0059 by hand. Do not apply them from a deploy. Until 0058 is applied, these writes answer `409 migration_pending`.

Read, expense, payout, and ops payout tokens get 403. `X-Agent-Name` is required.

MCP: `panam_create_manager`, `panam_assign_manager_car`, `panam_end_manager_assignment`. `panam_list_manager_assignments` already reads `GET /managers/:id/assignments`.

Manager lookup item: `{car_id, manager: {id, name, since, contact_ref: "manager:<id>", has_portal_account} | null, owner_type: "company" | "client"}`. Single-car reads add `as_of` at the top level; the list is `{as_of, assignments: [...]}`. The current assignment covers today with `start_date` inclusive and `end_date` exclusive. `owner_type` is `company` when the car's owner is an admin account (stored `is_admin` or `ADMIN_EMAILS`), else `client`. It never returns owner names, emails, or phone numbers, and writes nothing (no `team_write_log` row).

### Business financials (read-only)

`GET /api/portal/team/business-financials` returns the same figures as the admin Business Financials page, computed by the same `businessFinancials()` code (no second copy of the math), as monthly rollups only.

- Query: `?period=all` (default) or `?period=ytd`, or `?month=YYYY-MM` (wins over `period`). Anything else is `400 validation`. `today` is the America/New_York date.
- Auth: full or read token, plus the usual `X-Agent-Name` (missing is `400 agent_name_required`). The expense token answers `403 business_financials_scope`; the payout and ops payout tokens answer `403 payout_token_scope`; no token or a cookie session is `401`.
- Methods: GET only. The read token on any other method is `403 read_only_token` (before D1); the full token on POST, PUT, PATCH or DELETE is `405` with `Allow: GET`. Nothing is written or logged, and no cookie is set.
- Before migration 0033 the route answers `409 {"error":"conflict","reason":"migration_pending"}`, like the admin page.
- Response, exactly these keys (money in cents; each list is per month, oldest first):

```json
{
  "period": { "kind": "all|ytd|month", "label": "...", "month": null, "start": null, "end": null },
  "today": "YYYY-MM-DD",
  "summary": { "managementFeeCents": 0, "manualRevenueCents": 0, "retainedExtrasCents": 0, "renterReimbursementsCents": 0,
               "grossRevenueCents": 0, "managerPayCents": 0, "operatingExpensesCents": 0, "totalExpensesCents": 0, "netProfitCents": 0 },
  "managementFees": { "label": "...", "months": [{ "month": "YYYY-MM", "feeCents": 0 }] },
  "managerPay": { "label": "...", "months": [{ "month": "YYYY-MM", "payCents": 0 }] },
  "retainedExtras": { "label": "...", "months": [{ "month": "YYYY-MM", "extrasCents": 0 }] },
  "renterReimbursements": { "label": "...", "months": [{ "month": "YYYY-MM", "turoCents": 0, "wheelbaseCents": 0, "reimbursementCents": 0 }] }
}
```

- Deliberately **not** returned: the admin's `expenses[]` and `revenues[]` line items (free-text names, categories and notes). `operatingExpensesCents` and `manualRevenueCents` in `summary` are totals only. No owner, manager, car, trip, booking or renter identifiers appear anywhere. Retained extras and renter reimbursements count from 2026-11-01.
- MCP tool: `panam_get_business_financials(period?, month?)` (read).

### Business expenses (single entry)

`POST /business-expenses` already existed. The connector can now read and edit one row:

- `GET /api/portal/team/business-expenses/:id` — full or read token. Response `{ entry }` matches create: `id`, `name`, `category`, `amountCents`, `entryDate`, `note`, `createdAt`, `updatedAt`, `receipt` (`{ id, name, type, sizeBytes }` or `null`). The response also sets `ETag: "<updatedAt>"`. Unknown id: `404`. No token: `401`. Expense token: `403 business_financials_scope`. Payout tokens: `403 payout_token_scope`. Missing `X-Agent-Name`: `400`.
- `PATCH /api/portal/team/business-expenses/:id` — full token only (same write scope as create). Body may include any subset of `name`, `category`, `amountCents`, `entryDate`, `note`, plus `expectedUpdatedAt`. Same rules as create: name 1–120, category 1–60, amount a positive whole number of cents up to the per-entry cap, date a real `YYYY-MM-DD`, note 500 characters or fewer, no emails or phone numbers in name or note. Unknown fields and an empty body: `400`. The caller must send `If-Match` (the ETag, or the raw `updatedAt`) or `expectedUpdatedAt`. Missing both: `400`. If both are sent they must match. The write is one `UPDATE ... WHERE id = ? AND updated_at = ?`. A stale value: `409` `{ error: "conflict", reason: "stale", entry }` with the current row, and nothing is saved. The row keeps its id; nothing is deleted or recreated. `updated_at` and `updated_by` are stamped. The same D1 batch writes one `team_write_log` row: `action` `business_expense.update`, `car_id` NULL, `entity_id` the expense id, `agent_name` the `X-Agent-Name`, and `before_json` / `after_json` with only the fields whose values changed. Read token: `403 read_only_token`.
- Closed car statement and payout periods freeze trips, car expenses, `car_ledger`, owner payouts, manager payouts and manager reimbursements. They do not freeze `business_expenses`: those rows are the business's own books and are not on owner statements or payouts. There is no business-financials period close, so a PATCH is not refused for a closed car month. If a later freeze ever raises `period_closed`, the route answers `409` and saves nothing.
- No list route and no DELETE.
- MCP: `panam_get_business_expense(business_expense_id)` (read), `panam_update_business_expense(business_expense_id, name?, category?, amount_cents?, entry_date?, note?, expected_updated_at?)` (write). If `expected_updated_at` is omitted, the tool reads the row first and sends that `updatedAt`.

### Migration 0053 (not applied by this change)

`team_write_log` cannot store this row until the action CHECK includes `business_expense.update` and `car_id` may be NULL for that action. Apply by hand after a D1 Time Travel bookmark. Do not apply from a deploy. Until it is applied, PATCH answers `409 migration_pending` and writes nothing. GET still works.

```sql
-- migrations/0053_business_expense_write_log.sql
-- Rebuilds team_write_log (same pattern as 0032). Exact file is the source of truth.
```

The full SQL is in `migrations/0053_business_expense_write_log.sql`.

There are no period-close or car create/delete routes (trip imports: see [Trip imports](#trip-imports-headless-trip-import), full token only), and no payout route for the full, read or expense tokens. The only owner routes are the two payout-token routes in [naka-owner-payouts.md](./naka-owner-payouts.md): `GET /owners/:id/fleet-statement` and `POST /owners/:id/payouts` (allow-listed owner ids for the payout token, any owner for the ops payout token; migration 0030 adds `payouts.reference` and the `owner_payout.create` log action).

## Expense token and approval

Helm (fleet ops) needs to book expenses it has already shown Chris, without being able to edit or
delete anything and without being able to decide for itself that Chris approved. That is the
create-only expense token plus a server-enforced approval step.

**Requirement (Chris, 2026-12-05): before Helm writes anything through the MCP or the API, Helm's chat
with Chris shows an approval card that lists the exact entries (car, date, category, amount, note).
The write happens only after Chris approves. No card and no approval means no write.** This is
enforced by the portal API, not by prompt instructions.

### What the expense token can do

- Every `GET` the read token can do.
- `POST /expense-batches` (propose) and `POST /expense-batches/:id/commit` (commit an approved batch).
- Nothing else. `PATCH`, `DELETE`, income writes and car edits answer
  `403 {"error":"forbidden","reason":"expense_token_scope"}` before any D1 read or log row. A direct
  `POST /cars/:id/expenses` answers `403 ... "reason":"approval_required"` and writes nothing.
- The full token cannot propose or commit (`expense_token_only`); it keeps its direct write route.
- The read token is unchanged: every non-GET is still `403 read_only_token`.

### The flow

1. **Propose.** `POST /expense-batches` with `{"entries":[{carId, entryDate, category, amountCents, note}]}`
   (1 to 20 entries, unknown keys refused). Each entry goes through the same validation as an admin
   expense: category from the list (no `commission`), amount a positive whole number of cents up to the
   per-entry cap, note 200 characters or fewer with no email or phone number, the car exists, and the
   date is on or after the car's ledger start. The batch is stored `pending` (migration 0016,
   `expense_requests` and `expense_request_entries`, `source = 'agent'`, `billing = 'owner'`) and **nothing is written to `expenses`**.
   The response has the batch `id`, `summary` (one line per entry: car, date, category, amount, note),
   `summaryHash` (SHA-256 of the canonical entry list), `expiresAt` (24 hours) and `approvalPage`.
2. **Card.** Helm shows Chris an approval card in its chat with exactly the `summary` lines and the link
   to `/admin/expense-approvals/`. The card is the human-readable request. It is not what the server
   trusts (see limits). Chris decides each line on the portal page, so the card should say so
   ("approve or decline each line there"); the lines are numbered the same on the card and the page.
3. **Approve or decline each line.** Chris signs in to the portal as an admin and opens
   `/admin/expense-approvals/`. The admin menu (Owners and cars, Trip import, Managers, W-9s) includes an **Expense approvals** link, with a pending-count badge and a dashboard callout whenever any non-expired batch still has pending lines; owners and managers never see those.
   Every line has its own **Approve** and **Decline** control, and
   **Approve all** / **Decline all** decide every line still waiting. Each tap calls
   `POST /api/portal/admin/team-expense-batches/:id/decisions` with
   `{summaryHash, version, decisions: [{position, decision: "approved" | "declined"}]}` through the admin
   cookie session and CSRF check. `version` is the batch version the page loaded (it goes up by one on every
   decision). The team tokens never reach admin routes (401), and a non-admin gets 403.
   - A decision is refused with `409 stale_version` if the batch changed since the page loaded,
     `409 line_already_decided` if a line already has a decision (a decision is final),
     `409 hash_mismatch` if the entries no longer match the `summaryHash`, `410` if the batch expired,
     and `409 batch_<status>` if the batch is no longer pending. Nothing changes on a refusal.
   - The batch stays `pending` while any line is `pending`. When the last line is decided the batch is
     decided: `approved` if at least one line was approved, `rejected` if none were.
   - The older whole-batch routes still exist as shortcuts over the lines still pending:
     `.../approve` (needs `summaryHash`, optional `version`) and `.../reject` (optional `version`).
4. **Commit.** `POST /expense-batches/:id/commit` with `{summaryHash}` (the same hash the proposal returned;
   decisions never change it). The server writes **only the approved lines** stored with the batch, never
   anything from the request body and never a declined line, in one D1 batch with one `team_write_log`
   row per written line (`batchPosition` is the line number). Any line still pending, or the batch not approved:
   `403 approval_required` (with `pendingLines`). All lines declined (rejected): `409 batch_rejected`.
   Expired: `410`. Already committed, or a parallel commit that lost the race: `409 already_committed`
   and no rows. Entries are checked again at commit time (car still exists, ledger start, approved lines
   only), and the stored entries must still hash to the approved hash.
5. **Read back.** `GET /expense-batches/:id` (and `panam_get_expense_batch`) returns `version`, per-line
   `decision` (`pending`, `approved`, `declined`) and `decidedAt`, `pendingLines`, `approvedLines`,
   `declinedLines`, `approvedTotal`, and after the commit each written line's `expenseId`. The connector adds
   `statusLines` (`1. <line> -> approved`). Helm should tell Chris which lines were written and which were
   declined.

The tables are generalized so a later manager-submit flow (FE-25) can share them (`source = 'manager'`, optional `file_key`, `billing`, `decline_reason`, `resubmit_of`). There are no manager routes, payables table, or object storage here. Admin and team list queries only return `source = 'agent'` rows.

Migration `0017_expense_entry_decisions.sql` adds `expense_request_entries.decision` (`pending` | `approved` | `declined`, default `pending`) and `decided_at`. It is additive: the only other statements are a one-time, idempotent backfill that marks the lines of a batch the 0016 code had already approved/committed as `approved` and of a rejected batch as `declined`. `expense_requests.summary_hash` never covered decisions, so a batch proposed before the migration keeps its hash and works unchanged: its lines default to `pending`, it is decidable per line, and it commits with no re-propose. Until 0017 is applied, the new code answers `409 migration_pending` on the batch routes.

Audit: each expense carries `created_by` = the admin owner (like every connector write), and its
`team_write_log` row has `action: expense.create`, the calling `X-Agent-Name`, and `after_json` with the
entry plus `source: "helm-team-token"`, `batchId` and `batchPosition`. The batch row records the
proposer, the approving admin (`decided_by`, `decided_at`) and `committed_at`.

### What proves Chris approved, and the honest limits

- **Strongest, and what this does:** the approval is an action in a portal admin session (password
  login, cookie, CSRF). The expense token cannot reach it, and the server will not write without it.
  So Helm cannot approve its own batch, skip the card, or change the entries after approval (the hash
  binds approval and commit to the exact list).
- A tap on a card inside Helm's chat **cannot** be verified by the portal: it is a message in a chat the
  portal never sees, and anything Helm can read, Helm can claim. So the card alone is not an approval.
  **Chris's tap has to happen on the portal approval page (one link in the card).** If the UX must be
  chat-only, the only options are weaker: a connector-side gate (the MCP refuses to commit without an
  id from a separate tool step), which a modified or different client simply skips.
- The expense token is a bearer secret. Whoever holds it can propose batches (never write one). A
  stolen token can spam proposals; expiry, the 20-entry cap and the pending list limit that. It cannot
  write without an admin approving a batch.
- A compromised admin session can approve anything. That is the admin boundary the rest of the portal
  already relies on.
- Per-line decisions are final, are stamped with the deciding admin session (`decided_by`, last decider) and
  the time, and are guarded by the batch version, so two admin tabs cannot overwrite each other.
- Proposals with an identical existing expense are flagged (`existingExpenseId`) on the approval page so
  a retry is not booked twice by mistake; the server does not block an intentional duplicate.

### Go-live (not done by the PR)

1. Apply `migrations/0016_expense_requests.sql` to D1 `panamerica-portal` (a new table pair only; this PR only uses the agent source). Then `migrations/0017_expense_entry_decisions.sql` (per-line decisions): back up first, take a Time Travel bookmark, apply it by hand, then deploy `main` right after. If a batch was approved on the old page between the migration and the deploy, re-run the backfill statements at the end of 0017.
2. `wrangler pages secret put PORTAL_TEAM_EXPENSE_TOKEN --project-name panamerica-site` with a new random
   value of 32+ characters, different from `PORTAL_TEAM_TOKEN` and `PORTAL_TEAM_READ_TOKEN`.
3. Deploy the Pages project from `main` after the PR merges.
4. Give Helm the expense token as its write credential (its read token can stay for reads) and update
   its connector to this repo's `tools/car-connector-mcp` (new tools `panam_propose_expense_batch`,
   `panam_get_expense_batch`, `panam_commit_expense_batch`). Helm's card must list `summary` verbatim
   and link `/admin/expense-approvals/`; Helm commits only after the batch shows `approved` (every line
   decided, at least one approved), and it reports the written and declined lines from the response.

## Renter charges

The full team token reaches every `/renter-charges` route; the expense token reaches create, log attempt and read only (not waive or reopen). Routes: list, read, create, waive or reopen, log card attempts with the
brand and last 4 digits only. The read and payout tokens do not reach them. See `docs/renter-charges.md`.

## Trip imports (headless Trip Import)

Full team token (`PORTAL_TEAM_TOKEN`) only. Same pipeline and guards as the admin Import page
(`lib/portal/team-trip-imports.ts`). Built for Helm's Friday pre-payout routine.

| Route | What it does |
| --- | --- |
| `POST /imports` | Stage a preview. Wheelbase: `reservations` + `transactions`; Turo: `file` (multipart, same fields as the admin upload) or JSON `{platform, csv, filename}` / `{reservations, transactions, reservationsFilename, transactionsFilename}`. `201` with the review payload. |
| `GET /imports/:id` | The review payload of a staged, committed or discarded import (`404` if missing). |
| `POST /imports/:id/rows/:rowId/match` | `{"carId": n}`: match an unmatched or ambiguous row (the platform vehicle id is remembered). |
| `POST /imports/:id/rows/:rowId/skip` | Leave a row out of the commit (it becomes invalid/skipped). |
| `POST /imports/:id/rows/:rowId/discard` | Delete an invalid or skipped row from the preview (`409 not_invalid` otherwise). |
| `POST /imports/:id/commit` | Write the matched rows as trips. `409 unresolved_rows`, `409 bad_row`, `409 import_closed`. Rows in a closed period or on a retired car are skipped. |
| `POST /imports/:id/discard` | Drop a preview. `409 import_closed` once committed or discarded. |

Review payload: `importId`, `import` (platform, status, counts: total, matched, unmatched, ambiguous, invalid, alreadyImported, new), `rows` (each with `alreadyImported`), `unmatched`, `ambiguous`, `invalid`, `alreadyImported`, `reviewItems` (unmapped transaction types and warnings), `resolvedReviewItems`, `readyToCommit`. Commit adds
`summary: {inserted, updated, skipped, skippedInvalid, skippedClosedPeriod}` (counts) and the `skippedClosedPeriod` lines
(same shape as the admin route). Every POST response carries `writeLogId`.

Idempotent: a trip is keyed on (platform, external trip id). Uploading the same CSVs again gives a new preview whose rows
show `alreadyImported: true`; committing it updates those trips in place (`updated`), never duplicates them. Wheelbase
payments are upserted and never deleted or zeroed. Re-committing the same import is `409 import_closed`.

Tokens: read and expense tokens get `403 trip_import_scope` on every import route (a read-token POST is `403 read_only_token`
first); the payout and ops payout tokens get `403 payout_token_scope`. All before any D1 read.

Guest data: the Turo mapper drops Guest and pickup/return locations, and the Wheelbase mapper reads only allow-listed
columns (no First/Last Name, Phone, Email, Address, or the guest name in the transactions "Reservation" cell). On top
of that every team import response keeps only allow-listed review-detail keys and redacts any email address or phone
number in the filename, row errors and review detail.

Write log: one row per POST (`trip_import.preview`, `trip_import.row_match`, `trip_import.row_skip`, `trip_import.row_discard`, `trip_import.commit`, `trip_import.discard`),
`entity_id` = the import id, `car_id` NULL (the matched car on a row match), with the X-Agent-Name and counts only.
Migration `0032_team_trip_imports.sql` adds those actions and makes `team_write_log.car_id` nullable for trip_import rows only
(table rebuilt like 0030; every row and id kept). Until it is applied every import POST answers `409 migration_pending`
and stages nothing.

### Go-live (not done by the PR)

1. D1 Time Travel bookmark on `panamerica-portal`, then apply `migrations/0032_team_trip_imports.sql` once with `wrangler d1 execute panamerica-portal --remote --file migrations/0032_team_trip_imports.sql`.
2. Deploy `main` the normal way. No new secret: the routes use the existing `PORTAL_TEAM_TOKEN`.
3. Check: `GET /whoami` (full token) lists `trip_imports:write`; payout and ops payout tokens get `403 payout_token_scope` on `GET /imports/1`.

## Review items (committed imports)

Admin lists review items on `GET /api/portal/admin/imports/:id`. `import_review_items` has no status columns: a row is open until its detail JSON has a non-empty `resolved_at`. The admin Import page shows those open rows under "Needs a mapping" and resolved rows under "Resolved". The only admin write that resolves a row is `POST /api/portal/admin/imports/reapply-parked`, which stamps `resolved_at` and `resolved_as` and also updates the trip. There is no admin dismiss button.

The team routes mirror that list and add a dismiss that stamps the same resolution keys and does not apply the re-apply money change.

- `GET /api/portal/team/review-items?status=open` — full or read token. Optional `importId` and `carId`. `status` may also be `dismissed`, `resolved`, or `all`.
- `GET /api/portal/team/review-items/:id` — full or read token.
- `POST /api/portal/team/review-items/:id/dismiss` — full token only. Body `{ "note": "..." }`, 10 to 500 characters, stored after `redactTeamText`. `X-Agent-Name` is required. Allowed only when the parent import is committed and the item is still open. Sets `detail.resolved_at`, `detail.resolved_as` = `dismissed`, and `detail.dismiss_note`. Does not update `trips`, `wheelbase_payments`, `payouts`, or any other money table. Already dismissed: 200, idempotent, no second log row. Resolved another way (`resolved_at` set and `resolved_as` is not `dismissed`): `409 resolved_otherwise`. The status change and the `team_write_log` row (`trip_import.review_dismiss`, `entity_id` = the review item id) are one D1 batch.
- Read token POST: `403 read_only_token`. Expense, payout, and ops payout tokens: `403` before D1.
- Guest PII: same allow-listed detail keys and email/phone scrub as `GET /imports/:id`.
- MCP: `panam_list_review_items`, `panam_get_review_item`, `panam_dismiss_review_item`.

### Migration 0054 (not applied by this change)

`team_write_log.action` cannot store `trip_import.review_dismiss` until the CHECK includes that value. SQLite cannot widen a CHECK in place, and no existing action means "dismiss a review item", so the table is rebuilt in `migrations/0054_team_review_item_dismiss.sql`. Apply by hand after a D1 Time Travel bookmark. Do not apply from a deploy. Until it is applied, dismiss answers `409 migration_pending` and writes nothing. GET still works. `import_review_items` is not altered.

```sql
-- migrations/0054_team_review_item_dismiss.sql
-- Rebuilds team_write_log (same pattern as 0053) and adds action trip_import.review_dismiss.
```

## Maintenance

Full team token: list, read, create, update, note, link, and unlink maintenance items.

- `GET /maintenance` and `GET /cars/:id/maintenance` use the same filters as the admin list (`status`, `priority`, `carId`, `managerId`, `assignedManagerId`, `rentalImpact`, `overdue=1`, `needsRecord=1`).
- `GET /maintenance/:itemId` returns the item, its events, resolved links, and linked files (`id`/`fileId`, `name`, `mime`, `size`, `uploaded_at`, `fileUrl` under `/api/portal/team/maintenance/:id/files/:fileId`).
- `GET /maintenance/:itemId/files` lists those file links. `GET /maintenance/:itemId/files/:fileId` streams the file only when it is linked to that item (otherwise 404). Session `GET /api/portal/files/:id` stays closed to team tokens.
- `POST /maintenance/:itemId/files` (full token) uploads one file. Multipart fields: `file` (required) and `kind` (`quote`, `invoice`, `statement`, `photo`, `other`; omitted defaults to `quote`, same as the admin UI). Same RECEIPTS bucket, `receipts/<uuid>` key, PDF/JPEG/PNG/HEIC sniff, 10 MB cap, `expense_files` row and `maintenance_item_files` row as `POST /api/portal/admin/maintenance/:id/files`. Unknown item: 404. Bad kind, missing file, or disallowed type: 400. Over 10 MB: 413. Does not change item status, approvals, estimates, or any money. Each successful upload writes one `team_write_log` row (`maintenance.file_upload`). Removing a file stays closed to team tokens.
- `GET /maintenance/:itemId/approval` returns the current revision, submitted amount in cents, owner step status and timestamp, admin step status and timestamp, and revision history. Read-only: no approve or decline.
- `POST /cars/:id/maintenance`, `PATCH /maintenance/:itemId` (`expectedVersion`), `POST /maintenance/:itemId/notes`.
- `POST /maintenance/:itemId/links` links an existing expense or expense-request entry. A reimbursement link is `409` `connector_reimbursement` and the reimbursement row is not read.
- `DELETE /maintenance/:itemId/links/:linkId` soft-unlinks.

The read token can GET those routes. Any other method is `403` `read_only_token`. The expense, payout, and ops payout tokens are `403` `maintenance_token_scope` before D1, including GET. There is no reopen and no delete. Most maintenance writes are `maintenance_item_events`. A file upload also writes `team_write_log` (`maintenance.file_upload`). Team tokens cannot remove maintenance files.

MCP tools: `panam_list_maintenance`, `panam_get_maintenance`, `panam_list_maintenance_files`, `panam_download_maintenance_file`, `panam_upload_maintenance_file`, `panam_get_maintenance_approval`, `panam_add_maintenance`, `panam_update_maintenance`, `panam_add_maintenance_note`, `panam_link_maintenance`, `panam_unlink_maintenance`.

### Migration 0055 (not applied by this change)

`team_write_log.action` cannot store `maintenance.file_upload` until the CHECK includes that value. SQLite cannot widen a CHECK in place, and no existing action means "upload a maintenance file", so the table is rebuilt in `migrations/0055_team_maintenance_file_upload.sql`. Apply by hand after a D1 Time Travel bookmark. Do not apply from a deploy. Until it is applied, upload answers `409 migration_pending` and writes nothing. GET list and download still work. File tables are not altered.

```sql
-- migrations/0055_team_maintenance_file_upload.sql
-- Rebuilds team_write_log (same pattern as 0054) and adds action maintenance.file_upload.
```

## Expense approvals (read-only)

`GET /api/portal/team/expense-approvals?status=pending` lists pending manager expense requests and pending agent batch lines. Each row has `kind`, `id`, `itemId`, `carId`, `car`, `ownerId`, `amountCents`, `stage`, and `submittedAt`. No owner name or email. Full, read, and expense tokens. POST/PATCH/DELETE answer 405. There is no team approve or decline route.

MCP tool: `panam_list_expense_approvals`.

`panam_add_maintenance` takes optional `assigned_manager_id`, `due_date` and `vendor`, and `estimate_cents` may be 0 (never negative). `panam_update_maintenance` leaves omitted fields unchanged; to remove a value, name it in `clear` (for example `clear=["assigned_manager_id"]` to unassign, or `["due_date", "vendor", "blocked_reason"]`), which sends `null` for those fields.

## Admin docs page

`/admin/connector/` shows what the connector can and can't do. The static page is only a loader. After the admin session check it fetches `GET /api/portal/admin/connector-capabilities`, which goes through the same server-side admin check as the other admin APIs: 401 when signed out (the team token does not count), 403 for non-admins.

`lib/portal/connector-capabilities.ts` is the one list to edit when a tool or rule changes. It is server-only: only `lib/portal/handler.ts` imports it.

- `tests/portal/connector-capabilities.test.ts` (in `npm test`) fails if the list drifts from the tools registered in `tools/car-connector-mcp/panam_car_mcp.py`, the per-entry cap, or the expense categories; if a page, component, or client module imports it; or if the endpoint answers without an admin session.
- `tests/build/connector-bundle.test.ts` (`npm run test:bundle`, run in CI right after `npm run build`) greps every file under `out/` for the tool names, summaries, can't-do lines, rules, and the cap, and fails on any hit. Only the `/admin/` link label and the page title are allow-listed.

A small link at the bottom of `/admin/` points to the page.
