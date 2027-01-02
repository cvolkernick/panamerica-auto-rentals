# Panamerica car connector (MCP)

A thin stdio MCP server over the portal team API (`/api/portal/team/*`), modeled on
the FitDash MCP. Team agents use it to read and write car records. It does not read
receipt photos: the calling agent reads the receipt itself and passes structured
fields (date, category, amount in cents, short note). If anything is unclear, ask
before writing. The receipt FILE itself (a local PDF, JPG, PNG or HEIC, up to 10 MB) can be attached for
reference with `receipt_path` or the attach tools; the portal stores it privately, never reads it, and
serves it back only through the token-gated download tools or the signed-in portal.

| Tool | Endpoint | Access |
|------|----------|--------|
| `panam_list_cars` | `GET /cars` | read |
| `panam_get_car(car_id)` | `GET /cars/:id` | read |
| `panam_get_car_telemetry(car_id)` | `GET /cars/:id/telemetry` | read (full team token only; enabled integrations) |
| `panam_update_car(car_id, year?, make?, model?, color?, license_plate?, vin?, insurance_status?, insurance_type?)` | `PATCH /cars/:id` | write |
| `panam_list_expenses(car_id, month?)` | `GET /cars/:id/expenses` | read |
| `panam_add_expense(car_id, entry_date, category, amount_cents, note?, receipt_path?)` | `POST /cars/:id/expenses` (multipart when receipt_path is set) | write |
| `panam_attach_expense_receipt(car_id, expense_id, receipt_path)` | `PUT /cars/:id/expenses/:eid/receipt` (expense token: only when none) | write |
| `panam_remove_expense_receipt(car_id, expense_id)` | `DELETE /cars/:id/expenses/:eid/receipt` (full token) | write |
| `panam_download_expense_receipt(car_id, expense_id, save_to)` | `GET /cars/:id/expenses/:eid/receipt` | read |
| `panam_add_business_expense(name, category, amount_cents, entry_date, note?, receipt_path?)` | `POST /business-expenses` (full token) | write |
| `panam_get_business_expense(business_expense_id)` | `GET /business-expenses/:id` (full or read token) | read |
| `panam_update_business_expense(business_expense_id, name?, category?, amount_cents?, entry_date?, note?, expected_updated_at?)` | `PATCH /business-expenses/:id` (full token; sends If-Match / expectedUpdatedAt; reads first if omitted) | write |
| `panam_attach_business_expense_receipt(business_expense_id, receipt_path)` | `PUT /business-expenses/:id/receipt` (full token) | write |
| `panam_remove_business_expense_receipt(business_expense_id)` | `DELETE /business-expenses/:id/receipt` (full token) | write |
| `panam_download_business_expense_receipt(business_expense_id, save_to)` | `GET /business-expenses/:id/receipt` (full or read token) | read |
| `panam_upload_car_photo(car_id, photo_path)` | `PUT /cars/:id/photo` (full token; JPEG, PNG or WebP, <=5 MB; upload or replace) | write |
| `panam_remove_car_photo(car_id)` | `DELETE /cars/:id/photo` (full token) | write |
| `panam_download_car_photo(car_id, save_to)` | `GET /cars/:id/photo` (full, read or expense token) | read |
| `panam_list_car_blocks(car_id, from_date?, to_date?)` | `GET /cars/:id/blocks?from=&to=` (full, read or expense token) | read |
| `panam_create_car_block(car_id, start_date, end_date?, kind?, reason?, note?, maintenance_item_id?)` | `POST /cars/:id/blocks` (full token; kind service or blocked; end_date defaults to start_date) | write |
| `panam_delete_car_block(car_id, block_id)` | `DELETE /cars/:id/blocks/:blockId` (full token) | write |
| `panam_list_owners()` | `GET /owners` (full token; profile fields: id, name, email, createdAt, phone, SMS consent) | read |
| `panam_get_owner(owner_id)` | `GET /owners/:id` (full token; includes phone and SMS consent, read-only) | read |
| `panam_update_owner(owner_id, name)` | `PATCH /owners/:id` (full token; only `name` is editable) | write |
| `panam_create_owner(name, email, promo_first_month?, promo_start_date?)` | `POST /owners` (full token; promo omitted, `null` or `""` = no promo; duplicate email 409) | write |
| `panam_create_car(owner_id, year, make, model, color, license_plate, vin, insurance_status?, insurance_type?)` | `POST /cars` (full token; returns the new car `id`; duplicate VIN 409) | write |
| `panam_update_expense(car_id, expense_id, ...)` | `PATCH /cars/:id/expenses/:eid` | write |
| `panam_delete_expense(car_id, expense_id)` | `DELETE /cars/:id/expenses/:eid` (connector-created rows only) | write |
| `panam_list_income(car_id, month?)` | `GET /cars/:id/income` | read |
| `panam_add_income(car_id, start_date, end_date, payout_cents, ...)` | `POST /cars/:id/income` | write |
| `panam_update_income(car_id, income_id, ...)` | `PATCH /cars/:id/income/:tid` (manual income only) | write |
| `panam_delete_income(car_id, income_id)` | `DELETE /cars/:id/income/:tid` (connector-created manual income only) | write |
| `panam_get_statement(car_id, month?)` | `GET /cars/:id/statement` | read |
| `panam_get_write_log(car_id?, limit?)` | `GET /write-log` | read |
| `panam_propose_expense_batch(entries)` | `POST /expense-batches` (expense token only; writes nothing) | write |
| `panam_get_expense_batch(batch_id)` | `GET /expense-batches/:id` (each entry has its own `decision`: pending, approved or declined; `statusLines` lists them) | read |
| `panam_commit_expense_batch(batch_id, summary_hash)` | `POST /expense-batches/:id/commit` (expense token only; refused until an admin has decided every line in the portal; writes only the approved lines) | write |
| `panam_get_car_manager(car_id)` | `GET /cars/:id/manager` | read |
| `panam_list_car_managers()` | `GET /managers/assignments` | read |
| `panam_list_managers()` | `GET /managers (managers with open assigned cars; no balances)` | read |
| `panam_get_manager(manager_id)` | `GET /managers/:id` (id, name, active, balance owed, phone and SMS consent; full or read token) | read |
| `panam_get_manager_ledger(manager_id, from_date?, to_date?, limit?)` | `GET /managers/:id/ledger?from&to&limit` (full or read token) | read |
| `panam_get_manager_amount_due(manager_id)` | `GET /managers/:id/payout-due` (full or read token) | read |
| `panam_list_manager_assignments(manager_id)` | `GET /managers/:id/assignments` | read |
| `panam_list_car_manager_history(car_id)` | `GET /cars/:id/managers` | read |
| `panam_assign_car_manager(car_id, manager_id, start_date?)` | `POST /cars/:id/manager (full token)` | write; today (America/New_York) or later, backdating is admin-only |
| `panam_unassign_car_manager(car_id, start_date?)` | `DELETE /cars/:id/manager (full token; closes the window, keeps history)` | write; today (America/New_York) or later, backdating is admin-only |
| `panam_list_manager_splits(manager_id)` | `GET /managers/:id/splits` (full or read token) | read |
| `panam_create_manager(name, email?, phone?)` | `POST /managers` (full token; no login, invite, or split) | write |
| `panam_assign_manager_car(manager_id, car_id, start_date, end_date?)` | `POST /managers/:id/assignments` (full token) | write; today (America/New_York) or later, backdating is admin-only |
| `panam_end_manager_assignment(manager_id, assignment_id, end_date)` | `PATCH /managers/:id/assignments/:assignmentId` (full token) | write; today (America/New_York) or later, backdating is admin-only |
| `panam_get_business_financials(period?, month?)` | `GET /business-financials` (full or read token only; monthly rollups, no line items) | read |
| `panam_list_maintenance(status?, priority?, car_id?, ...)` | `GET /maintenance` (full or read token) | read |
| `panam_get_maintenance(item_id)` | `GET /maintenance/:id` (activity and links) | read |
| `panam_list_maintenance_files(item_id)` | `GET /maintenance/:id/files` (full or read token) | read |
| `panam_download_maintenance_file(item_id, file_id, save_to)` | `GET /maintenance/:id/files/:fileId` (full or read token; 404 if not linked) | read |
| `panam_upload_maintenance_file(item_id, kind, file_path or content+filename)` | `POST /maintenance/:id/files` (full token; multipart `file` + `kind`; PDF/JPG/PNG/HEIC, <=10 MB) | write |
| `panam_get_maintenance_approval(item_id)` | `GET /maintenance/:id/approval` (full or read token) | read |
| `panam_list_expense_approvals(status?)` | `GET /expense-approvals?status=pending` (full, read, or expense token) | read |
| `panam_add_maintenance(car_id, title, category, ...)` | `POST /cars/:id/maintenance` (full token; does not create an expense) | write |
| `panam_update_maintenance(item_id, expected_version, ...)` | `PATCH /maintenance/:id` (full token; omitted fields stay; `clear` removes a value) | write |
| `panam_add_maintenance_note(item_id, text)` | `POST /maintenance/:id/notes` (full token) | write |
| `panam_link_maintenance(item_id, link_type, target_id?, ...)` | `POST /maintenance/:id/links` (full token; expense or expense-request entry; no reimbursement) | write |
| `panam_unlink_maintenance(item_id, link_id)` | `DELETE /maintenance/:id/links/:linkId` (full token; soft unlink, the money record stays) | write |

### Expense token (create-only) and approval

An agent that must only *create* expenses (Helm) gets `PORTAL_TEAM_EXPENSE_TOKEN` as its
`PANAM_TEAM_TOKEN`. With it, `panam_add_expense`, `panam_update_expense`, `panam_delete_expense`
and every other write are refused by the portal. The agent calls `panam_propose_expense_batch`,
shows the owner an approval card listing the exact entries (car, date, category, amount, note) plus
the portal approval link (`/admin/expense-approvals/`), and calls `panam_commit_expense_batch` only
after the batch reads `approved` (an admin decided every line and approved at least one). Each line is
approved or declined on its own and only approved lines are written. The portal enforces this: no
card and no approval means no write.
See docs/team-connector.md ("Expense token and approval").

### Car-to-manager lookup

Read-only. "Today" is the America/New_York date. The current manager is the assignment
with `start_date <= today` and no `end_date` or `end_date > today` (start inclusive, end
exclusive, the same rule as statements). A car with no covering assignment has
`manager: null`.

```json
{
  "as_of": "2026-11-25",
  "car_id": 2,
  "manager": {
    "id": 3,
    "name": "Ana Example",
    "since": "2026-11-01",
    "contact_ref": "manager:3",
    "has_portal_account": true
  },
  "owner_type": "company"
}
```

`GET /managers/assignments` returns `{"as_of": "...", "assignments": [ ...same item without as_of... ]}`,
one item per car in car-id order. `owner_type` is `company` when the car's owner is an admin
account (Panamerica-owned) and `client` otherwise. No owner names, no emails, and no phone
numbers are returned; map `contact_ref` to a contact in your own address book.

Owner payout tools (payout token or ops payout token only, see `docs/naka-owner-payouts.md`):
`panam_get_owner_balance(owner_id, month?)` (`GET /owners/:id/fleet-statement`) and
`panam_record_owner_payout(owner_id, period_month, paid_date, amount_cents, reference, note?)`
(`POST /owners/:id/payouts`, `reference` = the X Money transaction id, unique). The payout token works only for the
owner ids the server allow-lists (Naka, owner 6); the ops payout token works for any owner. Neither token can call
anything else.

Not available, on purpose: creating or deleting cars, moving a car to another owner,
payouts (apart from the payout-token tools above), period close, owner records (car data carries `ownerId` only), guest data,
manager emails or phone numbers, assigning or changing a car's manager,
and `commission` expenses (the management fee is computed by the statement from trip
income; existing commission rows are admin-only). Each entry is capped at 5,000,000
cents ($50,000). `PANAM_AGENT_NAME` is a self-asserted label for the write log, not a
credential.

Money rules stay in the portal: expenses come out of the car's proceeds, a shortfall
carries forward, payouts are due only on a net surplus, and the fee is figured per
trip on the platform's net payout (under 7 days 20%, 7-21 days 15%, over 21 days 10%).
Each car is self-contained.

### Trip imports (full team token)

Helm's Friday pre-payout routine can import platform CSVs without the admin browser page. These tools use the team
token (`PANAM_TEAM_TOKEN` / `PANAM_TEAM_TOKEN_FILE`, the full token), never `PANAM_PAYOUT_TOKEN_FILE`:

- `panam_preview_trip_import(csv_paths, platform=None)`: one Turo earnings CSV, or the two Wheelbase CSVs (reservations +
  transactions, any order; told apart by their headers). Reads the local files (UTF-8, 5 MB total) and stages a preview.
  Returns parsed rows, `alreadyImported` rows, unmatched/ambiguous/invalid rows, review items (unmapped types, warnings) and
  `readyToCommit`. No guest data comes back.
- `panam_get_trip_import(import_id)`: read it again.
- `panam_resolve_import_row(import_id, row_id, action, car_id=None)`: `match` (with car_id), `skip`, or `discard` (invalid or skipped rows).
- `panam_commit_trip_import(import_id)`: write the matched rows; returns `summary {inserted, updated, skipped, skippedInvalid, skippedClosedPeriod}`.
  Re-uploading the same CSVs and committing again updates trips in place. Refused while rows are unresolved.
- `panam_discard_trip_import(import_id)`: drop a preview.
- `panam_list_review_items(status=None, import_id=None, car_id=None)`: import review items. `status` is `open` (default), `dismissed`, `resolved`, or `all`. Full or read token.
- `panam_get_review_item(review_item_id)`: one review item. Full or read token.
- `panam_dismiss_review_item(review_item_id, note)`: dismiss an open item on a committed import. Full token only. Does not change trips, payments, or payouts.

Resolve only unambiguous matches yourself; flag anything unclear to Chris (through Grok) before committing. The read,
expense and payout tokens are refused on every import route. Needs migration 0032 on D1 (else `409 migration_pending`).

## Install

```bash
python3 -m venv ~/.venvs/panam-car-mcp
~/.venvs/panam-car-mcp/bin/pip install -r tools/car-connector-mcp/requirements.txt
```

## Configuration (env)

| Var | Default | Notes |
|-----|---------|-------|
| `PANAM_TEAM_TOKEN` | — | Bearer token. Takes precedence over the file. |
| `PANAM_TEAM_TOKEN_FILE` | `~/.config/panam-car-connector/token` | Keep it mode 600. Never commit it. |
| `PANAM_PAYOUT_TOKEN_FILE` | unset | Optional, e.g. `~/.config/panam-car-connector/ops-payout-token` (mode 600). When set, `panam_get_owner_balance` and `panam_record_owner_payout` read their bearer token from this file only; every other tool keeps using `PANAM_TEAM_TOKEN` / `PANAM_TEAM_TOKEN_FILE`. If the file is missing or empty those two tools raise an error; they never fall back to the team token. When unset, one token serves every tool, as before (Naka's single-token payout session is unchanged). |
| `PANAM_AGENT_NAME` | — | Required. Your agent name; stored on every write. |
| `PANAM_API_BASE` | `https://www.panamericafleet.com` | |
| `PANAM_TIMEOUT` | `20` | seconds |

The server side reads the same secret as `PORTAL_TEAM_TOKEN` (a Pages secret). Unset
or shorter than 32 characters means `/api/portal/team` answers 404.

### Ops payout token (one session for car ops and any-owner payouts)

Helm keeps its normal team token for car and trip tools and adds a separate ops payout token for owner payouts:

```
PANAM_TEAM_TOKEN_FILE=~/.config/panam-car-connector/token
PANAM_PAYOUT_TOKEN_FILE=~/.config/panam-car-connector/ops-payout-token   # mode 600, server secret PORTAL_TEAM_OPS_PAYOUT_TOKEN
PANAM_AGENT_NAME=Helm
```

The two owner tools send the ops token (it reads any owner and records any owner's payout, capped at the amount due,
with a unique `reference`); all other tools send the team token. If only `PANAM_PAYOUT_TOKEN_FILE` is set, the owner
tools work and the others report that no team token is configured. `GET /whoami` with the ops token reports
`tokenScope: "ops_payout"`. Naka sets only `PANAM_TEAM_TOKEN_FILE` (payout token file) as before.

### Read-only token

An agent that should only read gets the read-only token (`PORTAL_TEAM_READ_TOKEN` on the
server) in its token file instead. It works with every read tool (cars, expenses, income,
statements, write log, manager lookup). A write tool called with it raises
`CarConnectorError` ("this team token is read-only, so writes are not allowed. Nothing was
saved.") from the server's 403 `read_only_token`. The token never appears in the error. Nothing
is written and no log row is added. Check which token a session has with `GET /whoami`
(`tokenScope`: `full` or `read`).

## Calling the API directly (without the MCP)

Every request to `/api/portal/team/*` needs **two** headers. The MCP sets both for you; a direct
call (curl, scripts, another agent's HTTP tool) must send them itself:

| Header | Value |
|--------|-------|
| `Authorization` | `Bearer <token>`: the full team token or the read-only token |
| `X-Agent-Name` | The calling agent's name, 1-80 characters. Percent-encode anything outside plain ASCII (e.g. `·` or emoji). The server decodes it. |

The header name is matched case-insensitively (the server reads `x-agent-name`). Order of checks:
no/wrong token → `401`; read-only token on a non-GET → `403 read_only_token`; missing or invalid
`X-Agent-Name` → `400 {"error":"agent_name_required"}`. Every GET also needs the header, not just
writes. It labels the write log and is never used for authorization.

```sh
# <TOKEN> is a placeholder: read it from your token file, never paste it into chat or logs.
curl -sS https://www.panamericafleet.com/api/portal/team/whoami \
  -H "Authorization: Bearer <TOKEN>" \
  -H "X-Agent-Name: Helm%20%C2%B7%20Fleet%20Ops"
# → {"agentName":"Helm · Fleet Ops","tokenScope":"read","scope":"..."}

curl -sS https://www.panamericafleet.com/api/portal/team/managers/assignments \
  -H "Authorization: Bearer $(cat ~/.config/panam-car-connector/token)" \
  -H "X-Agent-Name: YourAgentName"
```

## Register it

```json
{
  "mcpServers": {
    "panam-cars": {
      "command": "/home/you/.venvs/panam-car-mcp/bin/python",
      "args": ["/path/to/panamerica-auto-rentals/tools/car-connector-mcp/panam_car_mcp.py"],
      "env": {
        "PANAM_TEAM_TOKEN_FILE": "/path/to/token",
        "PANAM_AGENT_NAME": "YourAgentName"
      }
    }
  }
}
```

## Tests

```bash
python -m pytest -q tools/car-connector-mcp/tests
```
