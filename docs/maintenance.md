# Maintenance backlog

Per-car work still to do: prioritize it, schedule it, assign it, and close it. Quotes, invoices, and receipts stay on the money records that already hold them. A maintenance item may point at those records. The pointer never approves, posts, or pays.

The schema is `migrations/0036_maintenance.sql`. The rules live in `lib/portal/maintenance.ts`. Admin, manager, and connector routes, the portal UI, and the MCP tools call that library.

Production is Cloudflare Pages plus D1. Do not apply 0036 from a deploy, from CI, or from a pull request. An operator applies it by hand after Grok's go.

## Taxonomy

Helm's S0 note (issue 1462, 2026-12-14) keeps these 13 categories and replaces the priority sentences and the suggested due dates. Priority, impact, and status enums are fixed in SQL. Categories are validated in code so the list can change without a migration. Optional extra categories from that note (`suspension_steering`, `insurance_docs`, `telematics_keys`) are not added: the seed list uses the 13, and S2 does not insert seed rows.

### Categories

`tires`, `brakes`, `battery`, `oil_fluids`, `ac_climate`, `engine_drivetrain`, `ev_hv`, `electrical`, `body_glass`, `safety_recall`, `inspection_registration`, `cleaning_detail`, `other`.

### Priority

| Value | Meaning | Suggested due date |
| --- | --- | --- |
| `p0` | Safety problem, or the car can't be rented. Pull it now; rental impact is do_not_rent. | today |
| `p1` | Fix before the next trip or within 72 hours. May rent only with caution. | today + 3 days |
| `p2` | Schedule within about 2 weeks. | today + 14 days |
| `p3` | Nice to have, cosmetic, or just watching. | none |

The suggestion is a form default only. `p0` requires rental impact `do_not_rent`.

### Rental impact

`none` (no effect on renting), `rent_with_caution` (ok with a note to the guest or a quick check), `do_not_rent` (the car can't go out).

The do-not-rent list counts **open** items only. Impact is a label. It does not block a calendar (#91 stays parked).

### Status

`reported`, `assigned`, `quoted`, `in_progress`, `completed`, `blocked`, `canceled`.

There is no `backlog` status and no `scheduled` status. `scheduled_date` is a field.

Default on create is `reported`. Priority defaults to `p2`. Impact defaults to `none`.

Since the auto-assign change, a create that omits `assignedManagerId` on a car with a current active manager is assigned to that manager, and its status defaults to `assigned` when `status` is also omitted (an explicit `status` is kept). Sending `assignedManagerId: null` keeps the item unassigned with the `reported` default. A car with no current active manager stays unassigned.

### Who reported it

`source` is `admin`, `manager`, or `connector`. The client does not choose it. A manager flags an item by creating it (`source` `manager`, status `reported`). Connector rows also store `agent_name` (the `X-Agent-Name` label).

## Lifecycle

Actors are `admin`, `manager`, and `connector`.

From `reported`, `assigned`, `quoted`, or `in_progress`, an item may move to any **other** of those four, or to `completed`, `blocked`, or `canceled`. Stages may be skipped forward (a manager fixing their own car can go `reported` → `in_progress` → `completed`).

From `blocked`, an item may move back to `reported`, `assigned`, `quoted`, or `in_progress`, or to `canceled`. It cannot go straight to `completed`.

`completed` and `canceled` are terminal for a manager and for the connector. An admin may reopen either one to `reported`. That write is action `reopen`, not `status`.

Any other pair, including staying on the same status, is `409` `bad_transition`.

### Fields the target status requires

| Target | Required |
| --- | --- |
| `assigned` | `assigned_manager_id` |
| `quoted` | `estimate_cents` (the quote; 0 is allowed) |
| `in_progress` | nothing extra |
| `blocked` | `blocked_reason` (1–200 characters) |
| `completed` | `completed_date`, not after today (Eastern) |
| `canceled` | `resolution_note` (1–500 characters) |

These are also SQL CHECKs. `p0` with any impact other than `do_not_rent` is refused in code (400), not by a CHECK, so a bad row cannot be inserted through the library.

## Assignment

`assigned_manager_id` is a manager who has an **open** assignment on that car today (`managerCarWindows` / `writableWindow`). Anyone with write scope may set or clear it. Each change is an `assign` event.

If the car's manager changes later, the item keeps its assignee and is flagged "assignee no longer manages this car" until someone reassigns it. The flag is `assigneeDrift`: the stored id is set and it is not the car's current open manager. At most one assignment is open per car.

## Open, overdue, summary, triage

**Open** = `reported`, `assigned`, `quoted`, `in_progress`, `blocked`. `completed` and `canceled` are never open.

**Overdue** = open and `due_date` < today. Today is `todayEastern()` (`America/New_York`). Overdue is computed, never stored. A due date of today is not overdue.

**Due in 7 days** = open and `due_date` from today through today+7, inclusive.

Summary counts, from the actor's in-scope rows before list filters:

- `open`
- `p0`, `p1`, `p2`, `p3` (open items only)
- `doNotRent` (open items with `do_not_rent`)
- `overdue`
- `dueIn7Days`
- `blocked` (status `blocked`)
- `quoted` (status `quoted`: a quote exists, work not started)
- `needsRecord`

**needsRecord** = status `completed`, a positive `actual_cents` or `estimate_cents` (zero is not a cost), and no active link. Filters narrow the item list. These tiles do not follow the list filters.

**Triage order:** `do_not_rent` first, then priority `p0`→`p3`, then overdue, then `due_date` ascending with null last, then oldest `created_at`, then `id`. List responses cap at 500 items and set `truncated`.

## Audit

Every successful mutation inserts exactly one row in `maintenance_item_events`, in the same D1 batch as the change. A write that cannot write its event fails whole. `updated_by`, `updated_at`, and `version` on the item are the event's actor, timestamp, and the bumped version.

`buildMaintenanceEvent` is the only builder. `at` is the server clock. The client does not supply a user id or a timestamp. Connector events use `teamActorId()` as `actor_user_id`, plus `actor_type` `connector`, `agent_name`, and `token_scope` `full`.

Actions: `create`, `update`, `status`, `assign`, `note`, `link`, `unlink`, `reopen`.

- `create` sets `to_status`. `from_status` is null.
- `status` and `reopen` set both. A status change that also edits fields is one `status` event. `changes` lists the side-effect fields.
- `update` and `assign` store `changes` as JSON `{ field: [before, after] }`. Field names are the API's camelCase names.
- `note` stores `note_text`. Correct a note by adding another note.
- `link` and `unlink` store `link_id`.

Free text (title, description, vendor, blocked reason, resolution note, note text, and text inside `changes`) is refused when it matches `noteLooksLikePii` (email or phone).

Events cannot be updated or deleted. Items and links cannot be deleted. SQL triggers raise `history_is_permanent`. Cancel an item; unlink a link. There is no DELETE route.

Item `version` starts at 1 and increments on every mutation. A patch carries `expectedVersion`. A mismatch is `409` `stale` and writes no event (enforced when the routes land).

An event returned by the API is:

`id`, `at`, `actorType`, `actorUserId`, `actorLabel`, `actorManagerId`, `agentName`, `action`, `fromStatus`, `toStatus`, `changes`, `noteText`, `linkId`.

`actorLabel` is `Admin`, the manager's name, or `connector: <agent>`. It is never an owner name or email. `at` is ISO UTC. The UI renders it in Eastern. Item ids are exposed as `createdByUserId` and `updatedByUserId`.

`maintenance_item_events` is the log. `team_write_log.action` is a fixed list and is not used.

## Links

Table `maintenance_links`. Many links per item. A link is optional. Types: `expense`, `expense_request_entry`, `manager_reimbursement`.

Document kind: `quote`, `invoice`, `receipt`, `other` (default `other`). It says what the record evidences. It does not change the record.

There is **no foreign key** to `expenses`, `expense_request_entries`, or `manager_reimbursements`. Deleting those rows keeps working. The link stores `snapshot_cents` and `snapshot_date` from the target at link time. If the target is gone, the read model sets `missing: true` and keeps the snapshot.

An active link is one with `unlinked_at` null. Unlink sets `unlinked_at` and `unlinked_by` once. The row stays. A later link to the same target is allowed. A second active link of the same item, type, and target is `409` duplicate. The same target may be linked to several items.

A trigger rejects a link whose `car_id` is not the item's (`link_car_mismatch`). The item's `car_id` cannot be changed (`history_is_permanent`).

### Who may link what

Checked in `validateMaintenanceLink`. The function only reads.

| Target | Rule |
| --- | --- |
| `expense` | The expense exists and `expenses.car_id` is the item's car. A manager also needs a writable window on that car, and the expense `entry_date` inside one of that manager's windows on the car. Admin and connector: any expense on the car. |
| `expense_request_entry` | The entry exists and its `car_id` is the item's car. `{requestId, position}` resolves to the entry id. A manager may link only a request with `source` `manager` and `submitted_by_account_id` equal to that manager's account (no such rows until FE-25). Admin and connector: any entry on the car, including agent batches. |
| `manager_reimbursement` | The row's `plate` is set and `normalizePlateKey` matches the car. A null plate is `plate_required`. A manager may link only their own (`manager_id`). Admin: any matching plate. Connector: refused (`connector_reimbursement`) before the row is read. |

Linking is allowed on every status, including `completed` and `canceled`. It does not change the target's amount, status, decision, or file. It does not grant receipt access. `canOpenReceipt` is unchanged. A manager who cannot open the file sees that a receipt is on file and gets no URL.

`linkedTotalCents` is the sum of live linked expenses and approved request lines. Unlinked rows, missing targets, pending or declined lines, and reimbursements are not in the sum. It sits beside `estimateCents` and `actualCents` as information. List rows include the same total as the item GET. The list reads it with one aggregate over active links, not one query per item.

Link and unlink never write `expenses`, `expense_requests`, `expense_request_entries`, `expense_files`, `manager_reimbursements`, `manager_payouts`, payouts, statements, or ledger tables. The admin record-expense route is the exception: it inserts one `expenses` row and its idempotency key in the same batch as the link, and a retry with that key does not insert a second expense.

## API contract

CSRF on every non-GET, same as the rest of the portal. Missing 0036: `409` `{"error":"conflict","reason":"migration_pending"}`. Validation: `400` `validation` with `fields`. A stale `expectedVersion` is `409` `{"error":"conflict","reason":"stale","item":...}`. An illegal status pair is `409` `bad_transition`.

Item, link, and unlink routes are registered for admin, for a manager with an open assignment, and for the team connector. Item GET returns `events`, resolved `links`, and `linkedTotalCents`. `needsRecord` counts active rows in `maintenance_links`.

Admin "Record expense for this item" is `POST /api/portal/admin/maintenance/:itemId/record-expense`. It inserts the expense, a row in `expense_idempotency` (migration `0037_expense_idempotency.sql`), and the link in one batch. The same `idempotencyKey` on a retry with the same date, amount and note returns that expense and does not insert another. The same key with a different date, amount or note answers `409` `idempotency_key_reused` and saves nothing. 0037 is not applied by this pull request. Until it is applied, that one route answers `409` `migration_pending`. Link and unlink of an existing record do not need 0037.

Maintenance code never updates an expense amount, a request, a reimbursement, a payout, or a statement. The record-expense route is the only maintenance path that inserts an expense, and only together with its link.

Admin (admin session; otherwise `403` `not_admin`, signed out `401`):

- `GET /api/portal/admin/maintenance`
- `GET` and `POST /api/portal/admin/cars/:id/maintenance`
- `GET` and `PATCH /api/portal/admin/maintenance/:itemId` (`expectedVersion` on PATCH)
- `POST /api/portal/admin/maintenance/:itemId/notes`
- `POST /api/portal/admin/maintenance/:itemId/links`
- `DELETE /api/portal/admin/maintenance/:itemId/links/:linkId` (soft unlink)
- `POST /api/portal/admin/maintenance/:itemId/reopen`
- `POST /api/portal/admin/maintenance/:itemId/approve` (`{ revision }`)
- `POST /api/portal/admin/maintenance/:itemId/decline` (`{ revision, reason }`)
- `POST /api/portal/admin/maintenance/:itemId/override-owner-approval` (`{ revision, reason }`)

### Admin override of a stuck owner step

Admin session only (`403` `not_admin` for a signed-in non-admin; `401` signed out). Team tokens, managers, and owners cannot call it. Body: `{ revision, reason }`. `reason` is required. Newlines and other whitespace are collapsed, then the result must be 10–500 characters, and it is refused when it looks like an email or phone number.

Applies only to the current revision. If that round is not `pending_owner`, the route answers `409` `not_pending_owner` and writes nothing. A stale revision is `409` `stale_revision`.

On success the round moves `pending_owner` → `pending_admin`, the same next state as a real owner approval. `owner_decided_by` is the acting admin and `owner_decided_at` is the server clock (required by the 0052 CHECK before `pending_admin`). The item version increments. One `maintenance_item_events` row is written with action `update` and changes `approvalStatus`, `ownerStepOverride` (`owner_step_overridden`), `ownerStepOverrideReason`, and `ownerStepOverriddenBy`. Item GET returns that event in `events`. `team_write_log` is not used.

The round update, item version bump, and audit event run in one D1 batch. The round update also requires the item to still be open and at the version read for this request. If any of those three writes does not change exactly one row, the batch rolls back and the route returns `409`.

The override does **not** insert an expense, ledger row, reimbursement, or link, and it does not call `onOwnerMaintenanceApproved`. After commit it emails admins that an admin overrode the owner step, and includes the reason. Admin still has to approve the estimate before work can start or complete. When that later admin approval emails the manager, and the item already has an active linked expense, the email says the expense is already linked and does not ask for a new reimbursement.

No new migration. The existing `maintenance_approval_rounds` and `maintenance_item_events` tables are reused. On the item detail, an admin sees **Override owner approval** while the current round is `pending_owner`. Managers and owners do not.

Manager (open assignment only; any other car is `404`, never `403`):

- `GET /api/portal/manager/maintenance` (`assignedToMe=1` optional)
- `GET` and `POST /api/portal/manager/cars/:id/maintenance`
- `GET` and `PATCH /api/portal/manager/maintenance/:itemId`
- `POST .../notes`, `POST .../links`, `DELETE .../links/:linkId` (own links only)

Managers cannot reopen. Expense requests are a separate write (`docs/manager-role.md`, FE-25). Every other manager route stays GET-only (`405` `manager_view_read_only`). The maintenance carve-out was approved by Chris on 2026-12-12.

Connector (service token; events use `actor_type` `connector`; not `team_write_log`):

- Full token: read and write. Read token: GET only (`403` `read_only_token`).
- Expense, payout, and ops_payout tokens: `403` `maintenance_token_scope` before D1.
- No reopen, no delete, no reimbursement link.
- Tools: `panam_list_maintenance`, `panam_get_maintenance`, `panam_add_maintenance`, `panam_update_maintenance`, `panam_add_maintenance_note`, `panam_link_maintenance`, `panam_unlink_maintenance`.
- `panam_add_maintenance` accepts `assigned_manager_id`, `due_date`, `vendor`, and a $0 `estimate_cents`. `panam_update_maintenance` clears a field only when it is named in `clear` (sent as `null`); omitted fields stay unchanged.

The per-car admin page is `/admin/cars/<plate>/maintenance/` (or `/admin/cars/id-<id>/maintenance/`). It lists service history, recurring intervals, and downtime. Admin writes service logs and intervals. Downtime uses the existing `car_blocks` routes. Owners can read their own car at `GET /api/portal/cars/:id/maintenance-page`. The admin fleet list shows an upcoming-maintenance badge.

List query: `status` (`open`, `all`, or one status), `priority`, `carId`, `managerId`, `assignedManagerId`, `rentalImpact`, `overdue=1`, `needsRecord=1`. Response: `{ items, summary, truncated }`. Items include a car label and the current manager's name and the assignee's name. They never include an owner name or email.

Item GET adds `events` (oldest first) and `links`.

## Portal UI

The per-car panel is on the admin car page and inside a manager's current car card. The fleet page uses the same detail. The dedicated history page is linked from the admin car page. Owners see a read-only maintenance section on `/owner/vehicle/`.

An admin, or a manager on a car they currently manage, can edit an existing item: title, category, priority, due date, vendor, assignee, estimate, and rental impact. Save sends `PATCH .../maintenance/:itemId` with `expectedVersion`. A `409` `stale` answer shows "This item was changed by someone else. Reload to see the latest." and a Reload action. A `409` `bad_transition` and field validation errors are shown as plain text. The form keeps what was typed.

The item detail can link an existing `expense` or `expense_request_entry`, and a `manager_reimbursement` where the API already allows it (admin, or a manager linking their own). That is `POST .../links`. Unlink is `DELETE .../links/:linkId` and only clears the pointer. A manager sees Unlink only on a link they added. There is no delete for the item, the event, or the link row.

When the current estimate revision is `pending_owner`, the admin item detail shows **Override owner approval** with a reason textarea and confirm. The control is hidden for managers. Confirm posts `POST /api/portal/admin/maintenance/:itemId/override-owner-approval`. The activity list then shows **Owner step overridden** with the reason.

## Apply and rollback

Re-check the number at apply time. 0036 follows `0035_trip_extras.sql`. 0020 and 0024 are unused on purpose.

Before apply, on production D1:

1. Fresh `d1 export` backup and a D1 Time Travel bookmark.
2. Read-only check. Stop unless the count is 0.

```sql
SELECT COUNT(*) AS n FROM sqlite_master
WHERE name IN ('maintenance_items', 'maintenance_item_events', 'maintenance_links');
```

3. After Grok's go, the operator runs wrangler against the remote database with `migrations/0036_maintenance.sql`. Not from CI, not from `npm run deploy`, not from a pull request.

Rollback of the code is a redeploy of the previous Pages build. The extra tables are harmless.

Rollback of the tables needs Grok's go, a fresh export first, and drops the triggers before the tables (the triggers refuse DELETE). Money tables are not touched.

```sql
DROP TRIGGER trg_maintenance_events_update;
DROP TRIGGER trg_maintenance_events_delete;
DROP TRIGGER trg_maintenance_links_update;
DROP TRIGGER trg_maintenance_links_delete;
DROP TRIGGER trg_maintenance_links_car;
DROP TRIGGER trg_maintenance_items_delete;
DROP TRIGGER trg_maintenance_items_car;
DROP TABLE maintenance_item_events;
DROP TABLE maintenance_links;
DROP TABLE maintenance_items;
```

## Seed

S1 inserts no backlog rows. Helm seeds through the connector after the migration is applied. The only item the spec names is the Tesla Model 3 tires: category `tires`, status `quoted`, estimate `54741` cents, priority `p1`, impact `rent_with_caution`, note "on hold, awaiting Chris approval (gate G2)". Helm re-checks that against live state before seeding. This feature does not approve or pay it, and it does not link an expense for it.
