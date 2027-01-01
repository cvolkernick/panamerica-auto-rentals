# Design: gated maintenance pipeline (estimate → work → actual → ledger)

Status: design only. No feature code in this change.  
Date: 2027-01-01  
Audience: Chris (decisions), then implementation PRs sliced in section 15.

This document replaces the two parallel tracks that exist today:

1. Maintenance estimate approval (`maintenance_approval_rounds`, migration 0052).
2. Manager expense requests (`expense_requests` source `manager`, FE-25).

Tonight a manager uploaded a finished-work invoice by editing the estimate. That PATCH silently reopened owner approval. No expense request reached admin.

Target, from Chris: **one gated pipeline per maintenance item**. Each stage unlocks the next. The manager UI shows one clear next step.

Estimate-stage rule (Chris, 2027-01-01): **any change to the estimate amount**, up or down, sends the item back for re-approval whenever the approver previously approved a different number. The new amount routes to whoever must approve **that** number: owner if **> $300.00**, admin if **≤ $300.00**. An approver never ends up with an amount they did not approve. Non-amount edits (notes, attachments) do not re-trigger. The manager UI warns that the amount edit will restart approval.

**PR 0** (sibling, shipping first): admin-only override of the owner estimate step, required reason. Item 45 is cleared with that override as a one-off. This design builds on PR 0 and does not re-propose the override.

---

## 1. Current system (what the code does today)

### 1.1 Two tracks

| Track | Where | What it does |
| --- | --- | --- |
| Estimate | `lib/portal/maintenance-approval-chain.ts`, `owner-maintenance-approval.ts`, `maintenance-routes.ts` | Manager or admin submits an estimate. Rounds live in `maintenance_approval_rounds`. Work (`in_progress` / `completed`) and admin `record-expense` are gated on an **approved** round whose `estimate_cents` still equals the item. |
| Expense | `lib/portal/manager-expense-requests.ts`, `/manager/expenses/`, `/admin/expense-approvals/` | Manager submits a separate request (receipt, amount, optional link to an **already approved** item, or an inline “unplanned repair”). Admin picks owner vs internal. Approval posts `manager_reimbursements` and, only for owner billing, a car `expenses` row. Internal billing posts **no** `business_expenses` row. |

The manager expense form is a second door. `/manager/expenses/` can link an approved item or invent an unplanned completed item. The maintenance item page has its own estimate form **and** an Edit form that still includes Estimate (`maintenance-form.tsx`). `PATCH .../maintenance/:id` with a changed `estimateCents` calls `buildNewApprovalRoundStatements`, which supersedes `pending_owner`, `pending_admin`, **and** `approved` rounds and inserts a new revision. `POST .../estimate` does the same and also forces status `quoted`.

That is the tonight failure: invoice upload via estimate edit = new revision = owner queue again. The actual never became an expense request. The silent part is the bug. Restarting approval when the **amount** changes is the intended rule going forward; notes and attachments must not change the amount.

### 1.2 Current estimate chain (0052)

Fixed threshold `APPROVAL_THRESHOLD_CENTS = 30000` ($300.00):

- Estimate **> $300.00** (`estimate_cents > 30000`): `pending_owner` → owner approve → `pending_admin` → admin approve → `approved`.
- Estimate **≤ $300.00**: `pending_admin` → admin approve → `approved`. Owner never sees it.
- Either decline (reason required) → `declined`. Manager revises or cancels.
- Any new estimate revision supersedes active rounds, including an already approved one.

Owner approve today does **not** return the item to the manager. It only moves the round to `pending_admin`. Admin still has to approve the estimate before work can start.

Work gate (`checkWorkApprovalGate`): no P0 override in current `main`. Connector cannot submit estimates (`submitMaintenanceEstimate` returns 404 for connector). Connector **can** PATCH `estimateCents` via `panam_update_maintenance`, which hits the same restart path.

Overrun rule on actuals (`evaluateOverrun`): re-approval if cumulative actual exceeds the approved estimate by more than 15% **or** more than $100, **or** if a job approved at ≤ $300 later exceeds $300.

Unplanned path: manager expense submit with `inlineMaintenance` inserts a **completed** item, a round with `unplanned = 1` and `pending_admin`, and a pending expense request. Over $300 the owner is notified; admin may still approve the expense.

Legacy 0042 tables (`owner_maintenance_approvals`, events, `portal_settings` threshold) are read-only history. `mark-paid-ready` is 410.

### 1.3 Ledgers

- **Owner car expenses**: `expenses` (migration 0005). Owner sees rows on that car. Receipts open through `canOpenReceipt` when `expenses.file_id` is set.
- **Panamerica business expenses**: `business_expenses` (0033). Admin books. Not on the owner car ledger. Internal manager-request approval does **not** write here today.
- **Manager ledger** (`manager-ledger.ts`, 0012/0038):  
  `ending = opening + share + approved reimbursements − payouts`.  
  Approval of a manager request inserts one `manager_reimbursements` row (`request_id` unique). Payouts are lump sums. There is no per-reimbursement “already paid / still due” split. `$144` paid to a manager is a `manager_payouts` row against the running balance, not a line on one job.

Admin `POST /admin/maintenance/:id/record-expense` (0037 idempotency) inserts a car expense and a link. It does not create a manager reimbursement.

### 1.4 Team connector today, and sibling PRs

On `main`, team maintenance is list/read/create/update/note/link/unlink. File upload/download on items is 404 for the connector. Estimate submit is 404 for the connector. Maintenance writes go to `maintenance_item_events`, not `team_write_log`. `team_write_log.action` is a closed CHECK (widened in 0032 and 0053).

Sibling PR, built separately, **read-only**: [PR 188](https://github.com/cvolkernick/panamerica-auto-rentals/pull/188) (`cursor/team-readonly-fleet-ops-4566`). This design **consumes** those routes and does not rebuild them:

- `GET /api/portal/team/maintenance/:id` (file links use team URLs)
- `GET /api/portal/team/maintenance/:id/files`
- `GET /api/portal/team/maintenance/:id/files/:fileId`
- `GET /api/portal/team/maintenance/:id/approval` (revision, amount, owner/admin steps, history)
- `GET /api/portal/team/expense-approvals?status=pending`

PR 188 adds no approve/decline. Full and read tokens may GET the maintenance reads. This design’s write routes (section 8.4) land in later PRs, after 188.

**PR 0** (sibling, shipping first, admin only): records an outside-portal owner decision on a `pending_owner` estimate, required reason. Used once to clear item 45. This design treats PR 0 as existing. Pipeline code calls that override; it does not add a second override route.

MCP today (`panam_car_mcp.py`): `panam_list_maintenance`, `panam_get_maintenance`, `panam_add_maintenance`, `panam_update_maintenance`, notes, link, unlink. No estimate-approval or actual-expense tools.

### 1.5 Agreement threshold

Management agreement Final v2026-12-23, Section 7: repairs **up to $300 per occurrence** may be authorized by Company without prior Owner approval. Owner written approval (email is sufficient) is required for any single repair, **or any month’s total maintenance**, above $300. Code today implements only the per-item rule. Monthly total is an open question (section 14).

---

## 2. Target pipeline (one item, one next step)

Each maintenance item has exactly one pipeline stage. The manager sees one primary action.

| Step | Who | Unlocks |
| --- | --- | --- |
| 1. Create item + estimate | Manager (admin may create too) | Estimate approval |
| 2. Estimate approval | Owner if estimate **> $300.00**; admin if **≤ $300.00**. **Exactly $300.00 goes to admin.** | Returns to manager when approved |
| 3. Do the work and pay | Manager | Actual-expense button |
| 4. Submit **actual** from the same item: actual cost, invoice/receipt, who paid | Manager. Button locked until estimate is approved | Admin actual queue |
| 5. Approve the actual | Admin | Ledger post |
| 6. Auto-post | System, in the approval batch | Owner car expense **or** Panamerica business expense, **and** manager reimbursement owed, with already-paid partials shown against it |

Guardrails:

- No separate “upload estimate” vs “upload expense” paths on the manager UI.
- After approval, **any** estimate amount change (up or down) restarts approval for the new number, with a UI warning. Notes and attachments do not restart approval.
- Owner-step override is PR 0 (admin only, required reason). Pipeline uses it; this design does not add another override.
- Migration maps existing items into the new stages. Additive and reversible. Exact rules in section 10.
- Ops agent: keep PR 188 reads; add team-token approve/decline for estimate revisions and actuals, actor = ops agent, **required permission note quoting where Chris authorized that specific item**. Team token does **not** perform the owner-step override; that stays admin-only on PR 0.

### 2.1 Owner step done outside the portal

Today, estimates over $300 need **owner then admin**. Chris’s target says the estimate routes to the owner **or** admin, then returns to the manager.

PR 0 ships the admin override first (required reason, admin only) and clears item 45. Owner session approve stays owner-only. After a successful owner approve **or** a PR 0 override, this design follows Chris’s target: the estimate is approved and the item returns to the manager. The extra admin estimate countersign that 0052 requires after owner approval is **removed** for new rounds once the pipeline flag is on. Admin still approves the **actual**. If Chris wants to keep the post-owner admin estimate countersign, say so before implementation; the state machine below assumes it is gone.

If a later amount change produces a new number **> $300.00**, the owner step applies again. A prior PR 0 override covers only the revision it recorded.

---

## 3. State machine

Pipeline stage is stored separately from `maintenance_items.status`. Work status (`reported`, `assigned`, `quoted`, `in_progress`, `completed`, `blocked`, `canceled`) stays the backlog lifecycle. Pipeline stage is the money gate.

### 3.1 Stages

| Stage | Meaning | Manager next step |
| --- | --- | --- |
| `needs_estimate` | Item exists, no submitted estimate | Submit estimate |
| `estimate_pending_owner` | Latest revision > $300.00, waiting on owner (or PR 0 override) | Wait. No actual button |
| `estimate_pending_admin` | Latest revision ≤ $300.00, waiting on admin | Wait. No actual button |
| `estimate_declined` | Owner or admin declined | Revise estimate or cancel |
| `estimate_approved` | Current revision approved (owner, admin, or PR 0 override) **and** item `estimate_cents` equals that approved amount. Work allowed | Do the work. Then submit actual |
| `reapproval_required` | Item estimate amount differs from the last approved amount, or actual exceeds approved amount (section 4.4) | Submit the current amount for approval. Actual locked |
| `actual_pending_admin` | Actual submitted, waiting on admin | Wait |
| `actual_declined` | Admin declined the actual | Fix and resubmit actual |
| `posted` | Actual approved and ledgers written (or adopted existing money rows) | None. Show posted amounts and reimbursement paid/due |
| `canceled` | Item canceled | None |

`blocked` on the item does not change pipeline stage. A blocked item keeps its stage; the manager next step adds “item is blocked”.

`estimate_approved` is valid only while `maintenance_items.estimate_cents` equals `approved_estimate_cents`. Any other amount is not an approved amount.

### 3.2 Transitions

| From | Event | Who | To | Guard |
| --- | --- | --- | --- | --- |
| (create) | Create item without estimate | Manager, admin, connector | `needs_estimate` | Car in actor scope |
| (create) | Create item with estimate | Manager, admin | route by threshold | Connector create-with-estimate still allowed as a backlog field; pipeline submit is a manager/admin action once the flag is on. See open questions |
| `needs_estimate` | Submit estimate `E` | Manager, admin | `E > 30000` → `estimate_pending_owner`; `E ≤ 30000` → `estimate_pending_admin` | Item open; `E` integer cents 0..5000000 |
| `estimate_pending_owner` | Owner approve `{revision}` | Owner session, car owner, `round.owner_id` matches | `estimate_approved` | Open item; latest revision; status `pending_owner`; revision amount equals item estimate |
| `estimate_pending_owner` | Owner decline `{revision, reason}` | Owner | `estimate_declined` | Reason 1–500 chars |
| `estimate_pending_owner` | PR 0 admin override `{revision, reason}` | Admin session only | `estimate_approved` | PR 0 rules. Required reason. Does **not** set `owner_decided_by` to the admin |
| `estimate_pending_owner` or `estimate_pending_admin` | Change estimate amount to `N` ≠ pending revision amount | Manager, admin | pending owner or admin by `N` | New revision. UI warning. Previous pending round superseded |
| `estimate_pending_owner` or `estimate_pending_admin` | Note or attachment only | Manager, admin | stage unchanged | Amount unchanged |
| `estimate_pending_admin` | Admin approve `{revision}` | Admin | `estimate_approved` | Latest revision `pending_admin`; revision amount equals item estimate |
| `estimate_pending_admin` | Admin decline | Admin | `estimate_declined` | Reason required |
| `estimate_pending_admin` | Team approve/decline estimate | Full team token | `estimate_approved` or `estimate_declined` | `permissionNote` required. Decline needs reason. Owner-pending items are not team-approvable |
| `estimate_declined` | Submit revised estimate | Manager, admin | pending owner or admin by new amount | New revision |
| `estimate_approved` | Start / complete work | Manager, admin | stage stays `estimate_approved` | Existing work gate, using approved revision amount |
| `estimate_approved` | Change estimate amount to `N` ≠ approved amount | Manager, admin | `reapproval_required`, then pending owner or admin by `N` | UI warning **before** submit. `confirmReapproval: true` required. Up or down both restart |
| `estimate_approved` | Submit the same amount again | Manager, admin | stays `estimate_approved` | No new round |
| `estimate_approved` | Note, attachment, title, vendor, dates, priority | Manager, admin | stays `estimate_approved` | Amount unchanged |
| `estimate_approved` | Submit actual | Manager | `actual_pending_admin` | Estimate approved for the current amount; invoice/receipt required; `whoPaid` required; actual > 0 |
| `reapproval_required` | Submit current estimate amount | Manager, admin | pending by that amount | |
| `actual_pending_admin` | Admin approve actual `{billing}` | Admin | `posted` | Posts ledgers (section 7). Current estimate still equals approved amount |
| `actual_pending_admin` | Admin decline actual | Admin | `actual_declined` | Reason required |
| `actual_pending_admin` | Team approve/decline actual | Full team token | `posted` or `actual_declined` | `permissionNote` required. Approve still requires `billing` |
| `actual_pending_admin` | Change estimate amount | Manager, admin | `reapproval_required` | Pending actual withdrawn or blocked until the new amount is approved |
| `actual_declined` | Resubmit actual | Manager | `actual_pending_admin` | |
| any open stage | Cancel item | Manager, admin | `canceled` | Existing cancel rules. Does not delete money rows |
| `posted` | Change estimate amount | Manager, admin | refused `409 already_posted` | Ledger correction is a separate admin money edit |
| `posted` | (none otherwise) | | | |

Illegal transitions: `409` with a stable `reason` (`estimate_not_approved`, `actual_locked`, `reapproval_required`, `stale_revision`, `permission_note_required`, `already_posted`). PR 0 keeps its own override error codes.

### 3.3 Who can act (summary)

| Action | Manager | Owner | Admin | Team full | Team read |
| --- | --- | --- | --- | --- | --- |
| Create item, submit estimate, submit actual | yes, assigned cars | no | yes | no (reads only, plus later writes in 8.4) | GET only |
| Approve/decline estimate ≤ $300 | no | no | yes | yes, with permission note | no |
| Approve/decline estimate > $300 | no | yes | PR 0 override only | no owner-step override | no |
| Approve/decline actual | no | no | yes | yes, with permission note | no |
| Record outside-portal owner approval | no | no | yes, PR 0, required reason | no | no |

Read token: every POST/PATCH is `403 read_only_token` before D1, same as today.

### 3.4 Threshold rule, including exactly $300

Use integer cents. Threshold `T = 30000`.

- `estimate_cents > 30000` → owner step. $300.01 (30001) goes to the owner.
- `estimate_cents ≤ 30000` → admin step. **Exactly $300.00 (30000) goes to admin.** Owner routes return 404 for that revision, same visibility rule as today (`estimate_cents > 30000`).
- `$0.00` is allowed (inspection / warranty). It is ≤ $300, so admin.
- Negative refused.

Routing uses the **new** amount after any change. An owner-approved $803.00 revised to $250.00 goes to admin. An admin-approved $250.00 revised to $301.00 goes to the owner.

This matches current `APPROVAL_THRESHOLD_CENTS` and agreement “up to $300” / “above $300”.

---

## 4. Estimate edits and re-approval

### 4.1 What must stop

These writes today open a new round whenever `estimateCents` changes, including a silent PATCH:

- `PATCH /api/portal/{manager,admin,team}/maintenance/:id`
- Edit form Estimate field
- `panam_update_maintenance(..., estimate_cents=...)`

After the pipeline flag is on:

- PATCH may change title, vendor, dates, priority, notes, and similar fields with no approval side effect.
- PATCH **must not** accept `estimateCents` on an item that already has a submitted revision. Amount changes go through `POST .../estimate` only, with the warning and `confirmReapproval: true` when a prior approval (or pending revision) exists.
- The Edit form drops the Estimate field. The item page shows the current amount, the last approved amount, and one next-step control.
- Attaching a quote, invoice, or photo does not change `estimate_cents` and does not open a round.

Until the flag is on, a **hotfix slice** (PR A in section 15) should already stop a silent PATCH from changing an approved amount: any amount change (up or down) requires `confirmReapproval: true`, shows the warning, and opens a new round routed by the new amount. Notes and attachments stay non-restarting. That hotfix is independently reversible.

### 4.2 Amount-change rule

Let `A` be the last **approved** revision’s `estimate_cents`, if any. Let `P` be the current pending revision’s amount, if any. Let `N` be the newly submitted estimate.

- First submit (`A` and `P` missing): route by `N`. No re-approval warning beyond the normal “this will be sent for approval” copy.
- Pending, `N = P`: no new round.
- Pending, `N ≠ P`: new revision, route by `N`. Warning that the pending approval will be replaced with the new amount.
- Approved, `N = A`: no new round. Stage stays `estimate_approved`.
- Approved, `N ≠ A` (higher **or** lower): re-approval. New revision. Route by `N` against $300. Stage leaves `estimate_approved`. Work and the actual button lock until the new amount is approved.
- Declined, any new submit: new revision, route by `N`.

The approver of `N` is whoever the threshold assigns to `N`, even if a different role approved `A`.

UI warning copy (any amount change after a pending or approved revision):

> Changing this estimate from $A to $N will send it back for approval. Work and the actual-expense button stay locked until the new amount is approved.

Use the pending amount in place of `$A` when nothing is approved yet.

### 4.3 Invoice is not an estimate

Uploading a finished-work invoice attaches a file with `document_kind = invoice` (0048) or as the actual’s receipt. It does not change `estimate_cents` and does not open a round. That is the tonight path, fixed: invoice upload is an attachment, and the actual is submitted from the same item after estimate approval.

### 4.4 Actual vs approved estimate

Keep a re-approval gate when the **actual** exceeds the approved estimate. Chris’s amount-change rule is about the estimate number; actuals still must not sneak past the approved cap.

Proposed rule (open question if Chris wants the current 15% / $100 band kept):

- If `actual_cents ≤ approved estimate`: no estimate re-approval. Admin still approves the actual.
- If `actual_cents > approved estimate`: `reapproval_required`. Manager submits a revised estimate of at least the actual, then resubmits the actual after approval.
- Crossing $300 still matters: approved at ≤ 30000 and actual > 30000 requires owner approval of the new amount, even if the dollar increase is small.

A lower actual does **not** change the approved estimate and does **not** restart estimate approval.

The current 15% / $100 **allowance** would be removed if any actual above the approved estimate reopens approval. Flagged in section 14.

---

## 5. Data model changes

All additive. No rewrite of `expenses`, `business_expenses`, `manager_reimbursements`, or `manager_payouts` rows during schema apply. Backfill is a separate, idempotent data step (section 10).

Suggested next migration numbers: **0054** schema, **0055** `team_write_log` action widen. Re-check at apply time. If PR 0 lands a migration first, take the next free numbers.

### 5.1 `maintenance_pipeline` (one row per item)

```sql
-- Sketch for 0054. Additive. Apply by hand after backup + Time Travel bookmark.
-- Do not apply from CI, deploy, or this design PR.

CREATE TABLE maintenance_pipeline (
  item_id INTEGER PRIMARY KEY REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  stage TEXT NOT NULL CHECK (stage IN (
    'needs_estimate',
    'estimate_pending_owner',
    'estimate_pending_admin',
    'estimate_declined',
    'estimate_approved',
    'reapproval_required',
    'actual_pending_admin',
    'actual_declined',
    'posted',
    'canceled'
  )),
  approved_revision INTEGER,
  approved_estimate_cents INTEGER CHECK (
    approved_estimate_cents IS NULL
    OR (approved_estimate_cents >= 0 AND approved_estimate_cents <= 5000000)
  ),
  billing TEXT CHECK (billing IS NULL OR billing IN ('owner', 'internal')),
  posted_expense_id INTEGER,            -- expenses.id when billing = owner; no FK (same precedent as maintenance_links)
  posted_business_expense_id INTEGER,   -- business_expenses.id when billing = internal
  posted_reimbursement_id INTEGER,      -- manager_reimbursements.id when who_paid = manager
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
```

`maintenance_approval_rounds` stays the revision history. Pipeline stage is derived on write from the latest round plus the actual row, and stored so list pages do not recompute ad hoc.

Round status mapping once the flag is on:

- `pending_owner` → stage `estimate_pending_owner`
- `pending_admin` **on an estimate revision** → `estimate_pending_admin`
- `approved` and item amount equals approved amount and no actual → `estimate_approved`
- `approved` but item amount differs from approved amount → `reapproval_required`
- `declined` → `estimate_declined`

Owner approve writes round status `approved` directly (not `pending_admin`). Existing `pending_admin` rows that already have `owner_decided_at` are treated as waiting on the **legacy** admin estimate countersign until mapped (section 10). A PR 0 override that marks the round approved maps to `estimate_approved` when the item amount still matches.

### 5.2 `maintenance_actuals`

```sql
CREATE TABLE maintenance_actuals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision >= 1),  -- actual resubmit counter, not estimate revision
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 5000000),
  entry_date TEXT NOT NULL,
  who_paid TEXT NOT NULL CHECK (who_paid IN ('manager', 'panamerica', 'owner')),
  billing_suggested TEXT CHECK (billing_suggested IS NULL OR billing_suggested IN ('owner', 'internal')),
  billing TEXT CHECK (billing IS NULL OR billing IN ('owner', 'internal')),
  file_id INTEGER,  -- expense_files.id; required at submit once receipts are on
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'withdrawn')),
  submitted_by INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT,
  decided_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  decided_at TEXT,
  decline_reason TEXT,
  expense_request_id INTEGER,  -- optional bridge to a legacy FE-25 request
  created_at TEXT NOT NULL,
  UNIQUE (item_id, revision)
);

CREATE UNIQUE INDEX idx_maintenance_actuals_one_pending
  ON maintenance_actuals (item_id) WHERE status = 'pending';
```

One pending actual per item. Decline keeps history; resubmit inserts `revision + 1`.

### 5.3 Override storage

PR 0 owns the admin override write and its audit row. This design does not add a second override table. Pipeline reads PR 0’s result: latest round approved, override reason stored by PR 0, actor admin.

Team decisions (section 8.4) store `permission_note` on the item event and on `team_write_log`. They do not write a PR 0 override.

### 5.4 Reimbursement partials

Payouts stay lump sums. Add an allocation table so one job can show paid vs due without rewriting payouts:

```sql
CREATE TABLE manager_reimbursement_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reimbursement_id INTEGER NOT NULL REFERENCES manager_reimbursements (id) ON DELETE RESTRICT,
  payout_id INTEGER NOT NULL REFERENCES manager_payouts (id) ON DELETE RESTRICT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT,
  UNIQUE (reimbursement_id, payout_id)
);
```

Display on the item and on payout-due:

- `reimbursementCents` = approved reimbursement amount  
- `paidCents` = sum of allocations (and any payout the admin marks against this reimbursement)  
- `dueCents` = `max(0, reimbursementCents - paidCents)`

Allocations never change `manager_payouts.amount_cents`. They only explain which payout covered which reimbursement. Sum of allocations for a payout cannot exceed that payout. Sum of allocations for a reimbursement cannot exceed the reimbursement.

### 5.5 Idempotency keys

```sql
CREATE TABLE maintenance_pipeline_idempotency (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 16 AND 80),
  item_id INTEGER NOT NULL REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

Actual submit and actual approve require `idempotencyKey`. Same key + same payload returns the first result. Same key + different payload → `409 idempotency_key_reused`.

### 5.6 `team_write_log` (0055 sketch)

Widen `action` CHECK, same rebuild pattern as 0053:

- `maintenance.estimate.approve`
- `maintenance.estimate.decline`
- `maintenance.actual.approve`
- `maintenance.actual.decline`

`car_id` stays set (maintenance always has a car). `entity_id` = item id. `before_json` / `after_json` include stage, revision, amounts, billing, posted ids, `permission_note`. No tokens, no owner email.

Maintenance item events still get a row (`actor_type` already allows `connector`). Team money/approval decisions write **both**.

PR 0 logs the admin override on the existing maintenance event path (and whatever PR 0 adds). Pipeline does not duplicate that log format.

### 5.7 Rollback of schema

Drop new tables in reverse dependency order. Existing money rows stay. Code rolled back ignores the new tables (`409 migration_pending` on new routes only). Do not drop 0052 rounds. Do not roll back PR 0 as part of this pipeline.

---

## 6. Admin override (PR 0, already shipping)

Do not add a new override route in the pipeline PRs.

PR 0 is admin-only, required reason, and is the one-off clear for item 45. After PR 0 lands, pipeline stage mapping treats a successful override like an owner approval of **that revision’s amount**: stage `estimate_approved` when the item amount still equals the overridden revision.

Owner `POST .../owner/maintenance-approvals/:id/approve` remains owner-session only.

A later amount change is a new revision. PR 0’s earlier override does not approve the new number.

---

## 7. Ledger posting and idempotency

Posting happens **only** when an actual moves `pending` → `approved`, in one D1 batch.

### 7.1 Inputs

- Actual amount, date, receipt, `who_paid`
- Admin (or team) `billing`: `owner` or `internal`
- Existing links on the item (`maintenance_links` type `expense`)

### 7.2 Posting rules

| billing | who_paid | Car `expenses` | `business_expenses` | `manager_reimbursements` |
| --- | --- | --- | --- | --- |
| owner | manager | Insert one row for the actual amount, unless an equal linked expense is adopted (7.3) | no | Insert one approved row for the actual amount, unless adopted |
| owner | panamerica | Insert or adopt car expense | no | no (manager is not owed) |
| owner | owner | no new car expense (owner already paid). Record note on the item | no | no |
| internal | manager | no | Insert one business expense | Insert reimbursement |
| internal | panamerica | no | Insert business expense | no |
| internal | owner | refuse `409` `billing_who_paid_mismatch` | | |

Owner-billed car expenses keep today’s owner visibility and receipt rules. Internal files stay admin-only (`canOpenReceipt`).

Today internal approval writes neither a car expense nor a business expense. Target step 6 says auto-post a Panamerica business expense. That is a behavior change; confirm in section 14.

Reimbursement `date` = approval day Eastern (`todayEastern()`), same as FE-25. Description stays ≤ 200 chars, no PII.

### 7.3 Adopt, do not double-post

Before insert, look for money already tied to the item:

1. Active `maintenance_links` with `link_type = 'expense'` whose `expenses.amount_cents` equals the approved actual and `car_id` matches.
2. `expense_request_entries.expense_id` for a manager request on this item.
3. `manager_reimbursements` already linked to the item, or with the same `request_id`.

If a matching car expense exists: **set `posted_expense_id` to that id. Do not INSERT another `expenses` row.**  
If a matching reimbursement exists: adopt it. Do not INSERT another.  
If a matching business expense exists: adopt it.

Mismatch (linked expense amount ≠ actual): `409` `linked_expense_mismatch`. Admin resolves by unlinking or correcting the actual. The pipeline never edits `expenses.amount_cents`.

Unique guards:

- `maintenance_pipeline.posted_expense_id` unique where not null  
- `posted_reimbursement_id` unique where not null  
- existing `idx_manager_reimbursements_request` remains for FE-25 rows  

Retry of approve after success returns the posted ids (`alreadyApproved: true`) and inserts nothing.

### 7.4 Partial payments

Approving the actual creates the full reimbursement (when `who_paid = manager`). It does **not** create a payout.

When admin records a manager payout, the UI may allocate part of that payout to open reimbursements. Example: reimbursement $803.00, allocate $144.00 from an existing payout, show **paid $144.00, due $659.00**.

If that payout is already in `manager_payouts` and already reduced the manager’s running owed balance, allocation is bookkeeping only. It must not insert a second payout.

### 7.5 What posting never does

- Does not change trip income, statements, or owner payouts.
- Does not delete or rewrite an existing expense.
- Does not mark a manager as paid. Payout remains a separate admin write.

---

## 8. API routes

CSRF on session writes. Team writes: Bearer full token + `X-Agent-Name`. Missing pipeline schema: `409 migration_pending`. Stale item `version` or round `revision`: `409`.

### 8.1 Manager

| Method | Path | Body | Stage effect |
| --- | --- | --- | --- |
| POST | `/api/portal/manager/cars/:id/maintenance` | existing create; optional estimate | `needs_estimate` or pending |
| POST | `/api/portal/manager/maintenance/:id/estimate` | `{ estimateCents, expectedVersion, confirmReapproval? }` | pending by threshold. Any amount change after a pending or approved revision requires `confirmReapproval: true` |
| POST | `/api/portal/manager/maintenance/:id/actual` | multipart or JSON: `{ amountCents, entryDate, whoPaid, billingSuggestion?, note?, expectedVersion, idempotencyKey }` + receipt file | `actual_pending_admin` |
| POST | `/api/portal/manager/maintenance/:id/actual/withdraw` | `{ expectedVersion }` | back to `estimate_approved` if still pending |
| GET | `/api/portal/manager/maintenance/:id` | | includes `pipeline: { stage, nextStep, approvedEstimateCents, actual, reimbursement: { amountCents, paidCents, dueCents } }` |

Locked actual: `409 estimate_not_approved`.  
Amount change without confirm: `409 reapproval_required` and no write.  
`/manager/expenses/` stays for **non-maintenance** categories (cleaning, fuel, tolls, …). Maintenance category on that form returns `409 use_maintenance_item` once the flag is on.

### 8.2 Owner

Keep:

- `GET /api/portal/owner/maintenance-approvals`
- `POST /api/portal/owner/maintenance-approvals/:id/approve` `{ revision }`
- `POST /api/portal/owner/maintenance-approvals/:id/decline` `{ revision, reason }`

Change after flag: approve sets round `approved` and stage `estimate_approved` (returns to manager). Owner still sees only revisions with `estimate_cents > 30000` on cars they own. Approve is refused if the item amount no longer equals that revision.

Owner car expense pages continue to read `expenses`. After post, the new or adopted row appears there.

### 8.3 Admin

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/portal/admin/maintenance-approvals` | Pending estimate rounds with stage `estimate_pending_admin`, plus owner-pending list |
| POST | `/api/portal/admin/maintenance/:id/approve` | Estimate ≤ $300, `{ revision }` |
| POST | `/api/portal/admin/maintenance/:id/decline` | `{ revision, reason }` |
| PR 0 route | admin owner-step override | Existing PR 0 contract. Pipeline does not redefine it |
| GET | `/api/portal/admin/maintenance-actuals?status=pending` | Actual queue (replaces maintenance rows on expense-approvals) |
| POST | `/api/portal/admin/maintenance/:id/actual/approve` | `{ revision, billing, expectedVersion, summaryHash, idempotencyKey }` |
| POST | `/api/portal/admin/maintenance/:id/actual/decline` | `{ revision, reason, expectedVersion }` |
| POST | `/api/portal/admin/managers/:id/reimbursement-allocations` | `{ reimbursementId, payoutId, amountCents }` |

Legacy `POST /admin/expense-requests/:id/approve` remains for non-maintenance requests and for in-flight maintenance requests until they are mapped.

### 8.4 Team (after PR 188)

Reads: use PR 188 as-is. After this pipeline ships, extend `GET .../approval` (additive fields) with `stage`, `nextStep`, actual status, posted ids, reimbursement paid/due. Do not break 188 clients.

Writes, **full token only**:

| Method | Path | Required body fields |
| --- | --- | --- |
| POST | `/api/portal/team/maintenance/:id/estimate/approve` | `revision`, `permissionNote` |
| POST | `/api/portal/team/maintenance/:id/estimate/decline` | `revision`, `reason`, `permissionNote` |
| POST | `/api/portal/team/maintenance/:id/actual/approve` | `revision`, `billing`, `permissionNote`, `idempotencyKey` |
| POST | `/api/portal/team/maintenance/:id/actual/decline` | `revision`, `reason`, `permissionNote` |

`permissionNote` rules:

- Required. Empty → `400 permission_note_required`.
- 1–1000 characters. No emails or phone numbers (`noteLooksLikePii`).
- Must quote where Chris authorized **that specific item** (item id, car, amount, and the quote or message reference). The server cannot prove the quote is real; it stores the note on the item event and `team_write_log`.
- Actor recorded as connector + `X-Agent-Name`. Never as the owner. Never as admin.

Estimate approve via team token:

- If stage is `estimate_pending_admin`: same as admin approve, and only for the current revision amount.
- If stage is `estimate_pending_owner`: **refuse** `409 owner_step_requires_admin_override`. Owner-step override is PR 0, admin only.

Read token on these POSTs: `403 read_only_token`. Expense/payout/ops-payout tokens: `403 maintenance_token_scope`.

MCP (later PR): `panam_approve_maintenance_estimate`, `panam_decline_maintenance_estimate`, `panam_approve_maintenance_actual`, `panam_decline_maintenance_actual`. Each takes `permission_note`. No team MCP tool for the owner-step override.

---

## 9. UI per stage

Manager item page: one primary button. Secondary actions (notes, attachments, block) stay available and do not restart approval. Expense upload is not a second primary path.

| Stage | Manager UI |
| --- | --- |
| `needs_estimate` | Primary: Submit estimate. Copy: estimates $300.00 or under go to admin; over $300.00 go to the car owner. |
| `estimate_pending_owner` | Status: Waiting for owner approval of $X (revision N). Amount edit shows the restart warning. No actual button. |
| `estimate_pending_admin` | Status: Waiting for admin approval of $X. Amount edit shows the restart warning. |
| `estimate_declined` | Show reason. Primary: Submit revised estimate. |
| `estimate_approved` | Show approved $X. Primary: Submit actual expense (unlocks here). Work status controls enabled. Amount edit shows the restart warning before save. |
| `reapproval_required` | Warning with old and new amounts. Primary: Submit revised estimate. Actual locked. |
| `actual_pending_admin` | Show submitted actual, receipt, who paid. Waiting for admin. |
| `actual_declined` | Reason. Primary: Resubmit actual. |
| `posted` | Posted ledger, reimbursement amount, paid, due. |
| `canceled` | Canceled. |

Owner: existing approval queue. After approve, the card moves to history. If the manager later changes the amount, a new revision appears when the new amount is still over $300. No actual-expense controls.

Admin:

- Estimate queue: items ≤ $300 pending admin; owner-pending list uses the PR 0 override control (reason required).
- Actual queue: amount vs approved estimate, receipt, who paid, billing choice, linked expense warning if a car expense is already on the item (“Expense #N already on this car. Approving will adopt it and will not post a second expense.”).

`/manager/expenses/` copy points maintenance to the item. `/admin/expense-approvals/` keeps agent batches and non-maintenance manager requests.

---

## 10. Migration mapping (existing items)

Schema apply inserts no pipeline rows. A later operator-run backfill, behind the flag still off, writes `maintenance_pipeline` from current facts. Re-runnable. Does not insert expenses, business expenses, reimbursements, or payouts.

### 10.1 Exact mapping rules

Evaluate in order. First match wins. Canceled items → `canceled` regardless of money.

| # | Current facts | New stage | Money action |
| --- | --- | --- | --- |
| M1 | `status = 'canceled'` | `canceled` | none |
| M2 | No `maintenance_approval_rounds` row, `estimate_cents` IS NULL | `needs_estimate` | none |
| M3 | No round, `estimate_cents` IS NOT NULL, item open | leave `needs_estimate` **or** create revision 1 in pending by threshold. **Default: create revision 1** so the item enters the gate. Open question if Chris wants these left untouched | none |
| M4 | Latest round `pending_owner` | `estimate_pending_owner` | none |
| M5 | Latest round `pending_admin` and `estimate_cents ≤ 30000` | `estimate_pending_admin` | none |
| M6 | Latest round `pending_admin` and `owner_decided_at` IS NOT NULL (legacy owner-then-admin) | `estimate_pending_admin` until Chris decides; **recommended map: `estimate_approved`** if owner already approved, because the target returns to the manager after owner approval | none |
| M7 | Latest round `declined` | `estimate_declined` | none |
| M8 | Latest round `approved`, item `estimate_cents` equals round amount, no pending manager expense request, no approved actual, item not fully posted | `estimate_approved` | none |
| M8b | Latest round `approved`, item `estimate_cents` differs from round amount | `reapproval_required` | none |
| M9 | Latest round `approved`, pending manager request linked to the item | `actual_pending_admin`. Insert `maintenance_actuals` from the request entry (amount, date, file, `who_paid = manager`) | none until admin approves the actual |
| M10 | Approved manager request, reimbursement exists, owner billing and `expense_id` set | `posted`. Adopt those ids | **do not insert** |
| M11 | Approved manager request, internal billing, reimbursement exists | `posted`. Adopt reimbursement. `posted_business_expense_id` stays null unless a matching business expense is found | do not insert a business expense during backfill (historical internals never wrote one) |
| M12 | Item has active link to car expense E, no manager request, latest round **not** approved | keep estimate stage from M4–M7. Set a flag `linkedExpenseId` for admin. Do not treat as posted | do not insert |
| M13 | Item has active link to car expense E, latest round approved, no reimbursement | `estimate_approved` with `linkedExpenseId`. Admin actual approval later adopts E | do not insert |
| M14 | `unplanned = 1` round still `pending_admin` | `actual_pending_admin` if a pending request exists, else `estimate_pending_admin` | none |
| M15 | Latest round `superseded` only | use the superseded row’s prior status only if no later revision exists; otherwise use latest revision | none |

Never map a pending estimate to `posted` just because an expense link exists.

### 10.2 Item 45 (Optima)

Item 45 is cleared with the PR 0 admin override as a one-off. It does not get a special migration path.

After that override, backfill uses the same rules as any other item (approved round → `estimate_approved`, existing linked car expense adopted later at actual approval so expense #36 is not posted twice). Mapper writes no money rows.

---

## 11. Audit

Every pipeline mutation writes one `maintenance_item_events` row in the same batch (`action` `update`, `changes` includes `pipelineStage`, `approvalRevision`, `approvalStatus`, amounts).

Team writes also insert `team_write_log` (after 0055) with `permission_note` inside `after_json`.

PR 0 override audit stays on PR 0’s path.

Notifications: reuse existing maintenance emails; add actual submitted / decided. Amount-change re-approval notifies the new approver the same way a first submit does.

---

## 12. Feature flag

`portal_settings` key `maintenance_gated_pipeline` = `0` or `1`. Default off.

- Off: current 0052 + FE-25 behavior, plus PR 0 override, except optional hotfix PR A (amount change on an approved estimate requires confirm and restarts approval for the new number, up or down).
- On: new manager next-step UI, actual routes, posting rules, team writes.
- Backfill may run while the flag is off; UI ignores pipeline rows until the flag is on.

Rollback of the flag is a settings write. Schema stays.

---

## 13. Tests plan

Implementation PRs add tests next to the existing portal suite (`tests/portal/maintenance-approval-chain.test.ts`, `maintenance-api.test.ts`, `owner-maintenance-approval.test.ts`, `manager-expense-requests.test.ts`). No tests ship in this design PR.

### 13.1 Estimate amount changes

| Case | Expect |
| --- | --- |
| Approved $250.00, submit $250.00 | stays `estimate_approved`; no new round |
| Approved $250.00, submit $280.00 without confirm | `409 reapproval_required`; amount unchanged |
| Approved $250.00, submit $280.00 with confirm | new round `pending_admin`; actual locked |
| Approved $250.00, submit $200.00 with confirm | new round `pending_admin` (decrease also restarts) |
| Approved $250.00, submit $301.00 with confirm | new round `pending_owner` |
| Approved $803.00, submit $250.00 with confirm | new round `pending_admin`; owner queue does not keep the old revision as current |
| Approved $300.00, submit $300.00 | no restart |
| Approved $300.00, submit $300.01 | `pending_owner` |
| Pending owner $803.00, change to $790.00 with confirm | old revision superseded; new `pending_owner` |
| Note only, or attach invoice/photo, amount unchanged | stage unchanged; no new round |
| PATCH with `estimateCents` after flag on | refused; client must use POST estimate |
| UI | warning visible before an amount change that will restart approval |

### 13.2 Threshold and actors

- $300.00 routes to admin; $300.01 routes to owner.
- Owner cannot approve a ≤ $300 revision (404).
- Admin estimate approve on `pending_owner` refused; PR 0 override is the admin path.
- Team approve on `pending_owner` refused `owner_step_requires_admin_override`.
- Team approve/decline without `permissionNote` refused.
- Read token POST refused `read_only_token`.

### 13.3 Pipeline and money

- Actual submit before estimate approval → `409 estimate_not_approved`.
- Actual approve with a matching linked car expense adopts that expense and inserts no second `expenses` row.
- Retry actual approve with the same idempotency key inserts nothing.
- Linked expense amount ≠ actual → `409 linked_expense_mismatch`.
- Internal billing posts business expense only if Chris confirms that rule; test both until decided, with the chosen rule locked in the implementation PR.
- Allocation cannot exceed payout or reimbursement; display due = amount − paid.

### 13.4 Migration mapper

- Dry-run writes nothing.
- Each rule M1–M15 has a fixture.
- Re-run is idempotent.
- Mapper inserts no expenses, reimbursements, or payouts.
- Item 45 is not a special mapper branch; after PR 0 override it follows the approved-round rule.

### 13.5 PR 0

Pipeline tests stub or call the landed PR 0 override. They do not re-specify PR 0’s own unit tests.

---

## 14. Open questions for Chris

1. **Owner-then-admin countersign.** Target text returns the item to the manager when the owner approves. Keep the current extra admin estimate approval after the owner, or drop it as this design recommends?
2. **Exactly $300.00.** This design sends $300.00 to admin. Confirm.
3. **Monthly $300 total** in agreement Section 7. Enforce in the pipeline, or keep per-item only?
4. **Actual over approved estimate.** Any amount above the approved estimate reopens approval (this design), or keep the 15% / $100 band?
5. **Internal billing.** Post a `business_expenses` row on actual approval (target step 6), or keep today’s “reimbursement only”?
6. **Who paid = owner or Panamerica.** Confirm the posting table in 7.2, including refusing owner-paid + internal billing.
7. **Unplanned repairs.** Fold into the same pipeline (create item, estimate = actual, then approve), or keep a break-glass unplanned path?
8. **Team token writes.** Full token only, as designed? Should the read token stay unable to approve?
9. **Connector estimate PATCH.** After the flag, refuse `estimateCents` on team PATCH the same way as manager PATCH?
10. **Legacy `pending_admin` after owner already approved (rule M6).** Map to `estimate_approved` or leave waiting for admin?
11. **Items with an estimate and no round (rule M3).** Create revision 1 on backfill, or leave them at `needs_estimate`?

Owner-step override is decided: PR 0, admin only, required reason.

---

## 15. PR slicing plan

Small, reversible PRs. Each implementation PR that needs schema says so. Flag default off unless noted.

| Slice | What | Migration | Flag | Reversible by |
| --- | --- | --- | --- | --- |
| **This PR** | This design doc only | none | n/a | close PR |
| **PR 0** (sibling, shipping first) | Admin-only owner-step override, required reason. Clears item 45 | whatever PR 0 needs | n/a | revert PR 0 |
| **PR 188** (sibling) | Team GET files, approval state, pending expense list | none | n/a | revert PR |
| **A. Amount-change confirm** | Any estimate amount change after pending/approved requires warning + `confirmReapproval`. Up or down. Notes/attachments do not restart. PATCH cannot silently change amount | none | optional; safe to ship unflagged | revert |
| **B. Schema** | 0054 tables + 0055 `team_write_log` actions. Routes answer `migration_pending` until applied. No new override table | **0054, 0055** (or next free after PR 0) | n/a | drop new tables; 0055 rebuild log |
| **C. Read model** | Item GET returns `pipeline` computed or stored. No UI change | needs B | off | revert |
| **D. Estimate gate** | Owner approve returns to manager. Amount-change rule from section 4. Uses PR 0 override; does not add one | needs B and PR 0 | `maintenance_gated_pipeline` | flag off |
| **E. Manager actual UI** | One next step. Actual submit from the item. Hide maintenance on `/manager/expenses/` | needs B | same flag | flag off |
| **F. Admin actual queue + posting** | Approve adopts existing expense/reimbursement. Internal posts business expense if Chris confirms Q5. Allocation UI | needs B | same flag | flag off; adopted rows stay (they pre-existed or were posted once) |
| **G. Backfill mapper** | Operator script/SQL implementing section 10. Dry-run first. No item-45 special case | none beyond B | flag still off | delete `maintenance_pipeline` / `maintenance_actuals` rows written by the mapper (money tables untouched) |
| **H. Team writes + MCP** | Section 8.4. Depends on 188 merged. No team owner-step override | needs 0055 | same flag | flag off; read routes remain |
| **I. Flag on** | Turn pipeline on after G dry-run | none | on | flag off |

Do not combine B+F+H. Do not apply pipeline migrations from CI or from the implementation PR. Operator applies by hand after backup, same as 0052.

Hotfix A can land before B. It makes amount-change restarts explicit and warned, including decreases.

---

## 16. Source index

- Estimate chain: `lib/portal/maintenance-approval-chain.ts`, `migrations/0052_maintenance_approval_chain.sql`
- Owner queue: `lib/portal/owner-maintenance-approval.ts`
- Item PATCH restart: `lib/portal/maintenance-routes.ts` (`patchItem`, estimate change → `buildNewApprovalRoundStatements`)
- Manager expenses: `lib/portal/manager-expense-requests.ts`, `app/manager/expenses/manager-expenses.tsx`
- Admin expense queue: `app/admin/expense-approvals/expense-approvals.tsx`
- Manager ledger: `lib/portal/manager-ledger.ts`, `migrations/0012_manager_ledger.sql`, `0038_manager_expense_requests.sql`
- Business expenses: `migrations/0033_admin_business_financials.sql`, `lib/portal/business-financials.ts`
- Car expenses: `migrations/0005_trips_expenses.sql`
- Item files: `migrations/0048_maintenance_item_files.sql`
- Record-expense idempotency: `migrations/0037_expense_idempotency.sql`
- Team log: `migrations/0007_team_write_log.sql`, `0053_business_expense_write_log.sql`
- Connector: `lib/portal/team.ts`, `tools/car-connector-mcp/panam_car_mcp.py`
- Agreement: `content/agreements/management-agreement.md` Section 7
- Sibling reads: https://github.com/cvolkernick/panamerica-auto-rentals/pull/188
- PR 0: admin owner-step override (sibling; treat as existing once landed)
