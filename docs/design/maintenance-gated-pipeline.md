# Design: gated maintenance pipeline (estimate → work → actual → ledger)

Status: Final — approved by Chris 2027-01-01  
Date: 2027-01-01  
Audience: implementation PRs sliced in section 15. No feature code in this change. Implementation starts only after the admin override PR ships.

This document replaces the two parallel tracks that exist today:

1. Maintenance estimate approval (`maintenance_approval_rounds`, migration 0052).
2. Manager expense requests (`expense_requests` source `manager`, FE-25).

Tonight a manager uploaded a finished-work invoice by editing the estimate. That PATCH silently reopened owner approval. No expense request reached admin.

Target: **one gated pipeline per maintenance item**. Each stage unlocks the next. The manager UI shows one clear next step.

Estimate-stage rules (Chris, 2027-01-01):

- Threshold is **per item**. No monthly aggregation. **Exactly $300.00** is under threshold.
- Estimate **≤ $300.00**: required, then auto-approved by policy. Manager may start work immediately. Admin gets an FYI notice, not a gate. Chris confirmed this at 6:22 PM ET on 2027-01-01.
- Estimate **> $300.00**: owner must approve before work. No exceptions except the existing admin override (PR 0). Owner approval is final for the estimate. Admin does not countersign the estimate. Admin’s gate is the **actual**.
- **Any change to the estimate amount**, up or down, restarts approval for the new number. Non-amount edits (notes, attachments) do not. The manager UI warns that the amount edit will restart approval.
- Every repair needs an estimate. No emergency / no-estimate path. No admin direct-actual path.

**PR 0**: admin-only override of the owner estimate step, required reason. Item 45 is cleared with that override as a one-off. This design builds on PR 0 and does not re-propose the override.

**PR 188** (merged): team read-only maintenance files, approval state, pending expense list. This design consumes those reads.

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

Work gate (`checkWorkApprovalGate`): connector cannot submit estimates (`submitMaintenanceEstimate` returns 404 for connector). Connector **can** PATCH `estimateCents` via `panam_update_maintenance`, which hits the same restart path.

Overrun rule on actuals (`evaluateOverrun`): re-approval if cumulative actual exceeds the approved estimate by more than 15% **or** more than $100, **or** if a job approved at ≤ $300 later exceeds $300. The pipeline replaces that band (section 4.4).

Unplanned path: manager expense submit with `inlineMaintenance` inserts a **completed** item, a round with `unplanned = 1` and `pending_admin`, and a pending expense request. The pipeline removes this path.

Legacy 0042 tables (`owner_maintenance_approvals`, events, `portal_settings` threshold) are read-only history. `mark-paid-ready` is 410.

### 1.3 Ledgers

- **Owner car expenses**: `expenses` (migration 0005). Owner sees rows on that car. Receipts open through `canOpenReceipt` when `expenses.file_id` is set.
- **Panamerica business expenses**: `business_expenses` (0033). Admin books. This pipeline never writes here.
- **Manager ledger** (`manager-ledger.ts`, 0012/0038):  
  `ending = opening + share + approved reimbursements − payouts`.  
  Approval of a manager request inserts one `manager_reimbursements` row (`request_id` unique). Payouts are lump sums. There is no per-reimbursement “already paid / still due” split.

Admin `POST /admin/maintenance/:id/record-expense` (0037 idempotency) inserts a car expense and a link. It does not create a manager reimbursement. The pipeline removes this as a way to skip the estimate and actual gates.

### 1.4 Team connector today

Team maintenance on `main` includes PR 188 reads:

- `GET /api/portal/team/maintenance/:id` (file links use team URLs)
- `GET /api/portal/team/maintenance/:id/files`
- `GET /api/portal/team/maintenance/:id/files/:fileId`
- `GET /api/portal/team/maintenance/:id/approval`
- `GET /api/portal/team/expense-approvals?status=pending`

PR 188 adds no approve/decline. Maintenance writes go to `maintenance_item_events`, not `team_write_log`. `team_write_log.action` is a closed CHECK (widened in 0032 and 0053).

MCP (`panam_car_mcp.py`): list/get/add/update maintenance, notes, link, unlink, plus PR 188 file and approval reads. No actual-expense tools.

### 1.5 Agreement threshold

Management agreement Final v2026-12-23, Section 7 mentions a monthly total as well as per occurrence. **This pipeline uses per item only.** No monthly aggregation.

---

## 2. Target pipeline (one item, one next step)

Each maintenance item has exactly one pipeline stage. The manager sees one primary action.

| Step | Who | Unlocks |
| --- | --- | --- |
| 1. Create item + estimate | Manager (admin may create too) | Estimate decision |
| 2. Estimate | **≤ $300.00**: auto-approved `policy:under_threshold`. **> $300.00**: owner (or PR 0 override). | ≤ $300: work immediately. > $300: work after owner approval |
| 3. Do the work and pay | Manager | Actual-expense button |
| 4. Submit **actual** from the same item: actual cost, invoice/receipt, who paid | Manager. Button locked until the current estimate amount is approved | Admin actual queue |
| 5. Approve the actual | Admin (or Helm team token with permission note) | Ledger post |
| 6. Auto-post | System, in the approval batch | Owner car expense always. Manager reimbursement only when `who_paid = manager`, with already-paid partials shown against it |

Guardrails:

- No separate “upload estimate” vs “upload expense” paths on the manager UI.
- After approval, **any** estimate amount change (up or down) restarts approval, with a UI warning. Notes and attachments do not.
- Owner-step override is PR 0 (admin only, required reason).
- Migration maps in-progress items as-is. Estimates with no approval round are **not** backfilled. Item 45 is cleared via PR 0.
- Helm team token may approve/decline **admin-step items only**: actuals. Under-threshold estimates have no admin step. Owner-step only via PR 0 admin override. Permission note required, quoting Chris’s item-specific OK.

### 2.1 Under-threshold model (≤ $300.00)

Submitting an estimate `E` where `E ≤ 30000`:

1. Round status becomes `approved`.
2. Approver is `policy:under_threshold` (not an admin user id).
3. Audit event records the amount and the rule (`estimate_cents <= 30000`).
4. Admin queue shows an **auto-approved, FYI** notice. No admin action is required.
5. Manager work (`in_progress`) unlocks immediately.

Admin may **flag** the item with a non-blocking note. Flag does not pause work and does not change stage.

If the manager later edits that auto-approved estimate to **> $300.00**, the new amount routes to the owner and **work must pause**. UI warning required.

If the manager edits an auto-approved estimate to a different amount that is still **≤ $300.00**, the new amount auto-approves again by the same policy. Audit records the new amount. Work stays unlocked.

### 2.2 Over-threshold model (> $300.00)

Owner approval is final for the estimate. No admin countersign. After owner approve or PR 0 override, stage is `estimate_approved` and work unlocks.

**Any amount change on an owner-approved estimate re-routes to the owner**, including a decrease that lands at or under $300.00. The owner previously approved a different number; they must approve the new number. Work pauses until that happens.

### 2.3 Panamerica-owned cars

Panamerica-owned cars are set up under their own owner entity and treated exactly like any other owner’s car. Approved actuals always post as owner car expenses on that car. There is no internal-billing path and no `business_expenses` write in this pipeline.

---

## 3. State machine

Pipeline stage is stored separately from `maintenance_items.status`. Work status (`reported`, `assigned`, `quoted`, `in_progress`, `completed`, `blocked`, `canceled`) stays the backlog lifecycle. Pipeline stage is the money gate.

### 3.1 Stages

| Stage | Meaning | Manager next step |
| --- | --- | --- |
| `needs_estimate` | Item exists, no submitted estimate | Submit estimate. Work locked |
| `estimate_pending_owner` | Latest revision > $300.00, waiting on owner (or PR 0 override) | Wait. Work locked. No actual button |
| `estimate_approved` | Current amount approved: owner, PR 0 override, or `policy:under_threshold`. Item amount equals approved amount | Do the work. Then submit actual |
| `reapproval_required` | Amount changed after approval, or actual exceeds the overrun band (section 4.4) | Submit the current estimate amount. Work paused if it had started. Actual locked |
| `actual_pending_admin` | Actual submitted, waiting on admin | Wait |
| `actual_declined` | Admin declined the actual | Fix and resubmit actual |
| `posted` | Actual approved and car expense written (or adopted). Reimbursement written only if manager paid | None. Show posted amounts and reimbursement paid/due |
| `canceled` | Item canceled | None |

There is no `estimate_pending_admin` stage. There is no `estimate_declined` wait for admin on under-threshold items. Owner decline of a > $300 estimate returns the manager to revise: stage `needs_estimate` with the decline reason shown, or a dedicated declined display that still requires a new estimate submit. This design uses `needs_estimate` plus `declineReason` on the latest round so the next step stays “submit estimate”.

`blocked` on the item does not change pipeline stage. A blocked item keeps its stage; the manager next step adds “item is blocked”.

`estimate_approved` is valid only while `maintenance_items.estimate_cents` equals `approved_estimate_cents`.

### 3.2 Transitions

| From | Event | Who | To | Guard |
| --- | --- | --- | --- | --- |
| (create) | Create item without estimate | Manager, admin, connector | `needs_estimate` | Car in actor scope |
| (create) | Create item with estimate `E` | Manager, admin | `E ≤ 30000` → `estimate_approved` (`policy:under_threshold`); `E > 30000` → `estimate_pending_owner` | `E` integer cents 0..5000000 |
| `needs_estimate` | Submit estimate `E` | Manager, admin | same routing as create-with-estimate | Item open; estimate required before work |
| `estimate_pending_owner` | Owner approve `{revision}` | Owner session, car owner | `estimate_approved` | Latest revision; amount equals item estimate |
| `estimate_pending_owner` | Owner decline `{revision, reason}` | Owner | `needs_estimate` | Reason 1–500 chars. Work stays locked |
| `estimate_pending_owner` | PR 0 admin override `{revision, reason}` | Admin session only | `estimate_approved` | PR 0 rules |
| `estimate_pending_owner` | Change estimate amount to `N` | Manager, admin | `N ≤ 30000` → `estimate_approved` by policy; `N > 30000` → `estimate_pending_owner` | New revision. UI warning |
| `estimate_approved` (policy) | Change amount to `N ≤ 30000` | Manager, admin | `estimate_approved` (policy again) | UI warning. Audit new amount + rule |
| `estimate_approved` (policy) | Change amount to `N > 30000` | Manager, admin | `estimate_pending_owner` | Work pauses. UI warning |
| `estimate_approved` (owner or PR 0) | Change amount to any `N` ≠ approved amount | Manager, admin | `estimate_pending_owner` | Always owner again. Work pauses. UI warning |
| any estimate stage | Note, attachment, title, vendor, dates, priority, admin flag | Manager, admin | stage unchanged | Amount unchanged |
| `estimate_approved` | Start work | Manager, admin | stage stays `estimate_approved` | Current amount approved |
| `estimate_approved` | Submit actual | Manager | `actual_pending_admin` | Receipt required; `whoPaid` required; actual > 0; overrun band not exceeded (else `reapproval_required`) |
| `reapproval_required` | Submit current estimate amount | Manager, admin | policy approve or `estimate_pending_owner` by the rules above | |
| `actual_pending_admin` | Admin approve actual | Admin | `posted` | Posts car expense (section 7) |
| `actual_pending_admin` | Admin decline actual | Admin | `actual_declined` | Reason required |
| `actual_pending_admin` | Team approve/decline actual | Full team token (Helm) | `posted` or `actual_declined` | `permissionNote` required |
| `actual_pending_admin` | Change estimate amount | Manager, admin | `reapproval_required` | Pending actual blocked until the new amount is approved |
| `actual_declined` | Resubmit actual | Manager | `actual_pending_admin` | |
| any open stage | Cancel item | Manager, admin | `canceled` | Does not delete money rows |
| `posted` | Change estimate amount | Manager, admin | refused `409 already_posted` | |
| work start while `needs_estimate` or `estimate_pending_owner` | | | refused `409 estimate_not_approved` | > $300: no exceptions except PR 0 |

Illegal transitions: `409` with a stable `reason` (`estimate_required`, `estimate_not_approved`, `actual_locked`, `reapproval_required`, `stale_revision`, `permission_note_required`, `already_posted`, `overrun_requires_reapproval`).

### 3.3 Who can act (summary)

| Action | Manager | Owner | Admin | Team full (Helm) | Team read |
| --- | --- | --- | --- | --- | --- |
| Create item, submit estimate, submit actual | yes, assigned cars | no | yes | no | GET only |
| Auto-approve ≤ $300 estimate | system on submit | no | FYI + optional flag | no | no |
| Approve/decline estimate > $300 | no | yes | PR 0 override only | no | no |
| Approve/decline actual | no | no | yes | yes, with permission note | no |
| Record outside-portal owner approval | no | no | yes, PR 0, required reason | no | no |
| Flag auto-approved estimate | no | no | yes, non-blocking note | no | no |

Read token: every POST/PATCH is `403 read_only_token` before D1.

### 3.4 Threshold rule, including exactly $300

Use integer cents. Threshold `T = 30000`. Per item only.

- `estimate_cents > 30000` → owner step. $300.01 (30001) goes to the owner.
- `estimate_cents ≤ 30000` → under-threshold policy. **Exactly $300.00 (30000) auto-approves.** Owner routes return 404 for that revision.
- `$0.00` is allowed. It is ≤ $300, so policy auto-approve.
- Negative refused.

---

## 4. Estimate edits, work pause, and actual overrun

### 4.1 What must stop

These writes today open a new round whenever `estimateCents` changes, including a silent PATCH:

- `PATCH /api/portal/{manager,admin,team}/maintenance/:id`
- Edit form Estimate field
- `panam_update_maintenance(..., estimate_cents=...)`

After the pipeline flag is on:

- PATCH may change title, vendor, dates, priority, notes, and similar fields with no approval side effect.
- PATCH **must not** accept `estimateCents` on an item that already has a submitted revision. Amount changes go through `POST .../estimate` only, with the warning and `confirmReapproval: true` when a prior approval or pending owner revision exists.
- The Edit form drops the Estimate field.
- Attaching a quote, invoice, or photo does not change `estimate_cents` and does not open a round.

Until the flag is on, hotfix slice A (section 15) should already stop a silent PATCH: any amount change requires `confirmReapproval: true` and the warning.

### 4.2 Amount-change rule

Let `A` be the last approved amount, if any. Let `N` be the newly submitted estimate.

- First submit: route by section 2.1 / 2.2.
- `N = A`: no new round.
- Policy-approved `A ≤ 30000`, `N ≤ 30000`, `N ≠ A`: auto-approve `N` by policy. Work stays unlocked.
- Policy-approved `A ≤ 30000`, `N > 30000`: `estimate_pending_owner`. Work pauses.
- Owner-approved (or PR 0) `A`, any `N ≠ A`: `estimate_pending_owner`. Work pauses. Even if `N ≤ 30000`.
- Pending owner, `N` changes: new revision routed by `N` (policy if `N ≤ 30000`, owner if `N > 30000`).

UI warning copy:

> Changing this estimate from $A to $N will send it back for approval. Work pauses until the new amount is approved.

If the item is `in_progress` and the new stage is `estimate_pending_owner`, the server sets work back so the manager cannot continue until approval. Exact work-status write: leave `in_progress` but refuse further progress writes, **or** move status to `quoted`. Implementation PR D picks one and tests it; the product rule is work must pause.

### 4.3 Invoice is not an estimate

Uploading a finished-work invoice attaches a file with `document_kind = invoice` (0048) or as the actual’s receipt. It does not change `estimate_cents` and does not open a round.

### 4.4 Actual vs approved estimate

Band:

```
allowance_cents = min(5000, floor(approved_estimate_cents * 10 / 100))
```

`$50.00` is 5000 cents. 10% uses integer floor.

- If `actual_cents ≤ approved_estimate_cents + allowance_cents`: normal admin actual approval. No estimate re-approval.
- If `actual_cents > approved_estimate_cents + allowance_cents`: `reapproval_required`. Manager submits a revised estimate of at least the actual. Re-approval goes to **whoever approved the current estimate**:
  - approved estimate **> $300.00** (owner or PR 0): owner must approve the revised estimate before the actual can be submitted again.
  - approved estimate **≤ $300.00** (policy): revised estimate follows section 2.1 / 2.2. If the revised amount is still ≤ $300.00, policy auto-approves. If it is > $300.00, owner must approve and work stays paused until then.
- A lower actual does not change the approved estimate and does not restart estimate approval.
- Crossing $300 on the **revised estimate** still routes that estimate to the owner.

Examples:

| Approved estimate | Allowance | Actual within band | Actual needs estimate re-approval |
| --- | --- | --- | --- |
| $300.00 | min($50, $30) = $30 | ≤ $330.00 | > $330.00 |
| $803.00 | min($50, $80.30) = $50 | ≤ $853.00 | > $853.00 |
| $100.00 | min($50, $10) = $10 | ≤ $110.00 | > $110.00 |
| $0.00 | min($50, $0) = $0 | ≤ $0 (actual must be > 0, so any positive actual on a $0 estimate exceeds the band) | any actual > $0 |

The current 15% / $100 rule is retired when the flag is on.

---

## 5. Data model changes

All additive. No rewrite of `expenses`, `manager_reimbursements`, or `manager_payouts` rows during schema apply. This pipeline does not write `business_expenses`. Backfill is a separate data step (section 10).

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
  approved_by TEXT CHECK (
    approved_by IS NULL
    OR approved_by IN ('owner', 'admin_override', 'policy:under_threshold')
  ),
  admin_flag_note TEXT CHECK (
    admin_flag_note IS NULL OR length(trim(admin_flag_note)) BETWEEN 1 AND 500
  ),
  posted_expense_id INTEGER,            -- expenses.id; always the car expense
  posted_reimbursement_id INTEGER,      -- manager_reimbursements.id when who_paid = manager
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
```

Round status mapping once the flag is on:

- `pending_owner` → `estimate_pending_owner`
- `approved` and item amount equals approved amount and no actual → `estimate_approved`
- `approved` but item amount differs → `reapproval_required`
- under-threshold submit writes round `approved` with approver recorded as policy (store `approved_by` on the pipeline row; round `admin_decided_by` stays null)

Owner approve writes round status `approved` directly (not `pending_admin`).

### 5.2 `maintenance_actuals`

```sql
CREATE TABLE maintenance_actuals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 5000000),
  entry_date TEXT NOT NULL,
  who_paid TEXT NOT NULL CHECK (who_paid IN ('manager', 'company', 'owner')),
  file_id INTEGER,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'withdrawn')),
  submitted_by INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT,
  decided_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  decided_at TEXT,
  decline_reason TEXT,
  expense_request_id INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (item_id, revision)
);

CREATE UNIQUE INDEX idx_maintenance_actuals_one_pending
  ON maintenance_actuals (item_id) WHERE status = 'pending';
```

No `billing` column. Every approved actual posts to the car’s owner expense ledger.

### 5.3 Override storage

PR 0 owns the admin override write and its audit row. This design does not add a second override table.

### 5.4 Reimbursement partials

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

Display: `reimbursementCents`, `paidCents`, `dueCents = max(0, reimbursementCents - paidCents)`. Allocations never change payout amounts.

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

### 5.6 `team_write_log` (0055 sketch)

Widen `action` CHECK:

- `maintenance.actual.approve`
- `maintenance.actual.decline`

Team does not approve estimates in this design (no admin estimate step). `car_id` stays set. `entity_id` = item id. `after_json` includes `permission_note`.

### 5.7 Rollback of schema

Drop new tables in reverse dependency order. Existing money rows stay. Do not drop 0052 rounds. Do not roll back PR 0 as part of this pipeline.

---

## 6. Admin override (PR 0, already shipping)

Do not add a new override route in the pipeline PRs.

PR 0 is admin-only, required reason, and is the one-off clear for item 45. After PR 0 lands, a successful override is treated like owner approval of **that revision’s amount**: stage `estimate_approved`, `approved_by = admin_override`.

A later amount change is a new revision and goes to the owner again.

---

## 7. Ledger posting and idempotency

Posting happens **only** when an actual moves `pending` → `approved`, in one D1 batch.

### 7.1 Inputs

- Actual amount, date, receipt, `who_paid` (`manager` | `company` | `owner`)
- Existing links on the item (`maintenance_links` type `expense`)

### 7.2 Posting rules

Every approved actual posts **one car expense** on the item’s car (the owner entity for that car, including Panamerica’s own owner entity).

| who_paid | Car `expenses` | `manager_reimbursements` | `business_expenses` |
| --- | --- | --- | --- |
| manager | Insert, unless an equal linked expense is adopted (7.3) | Insert one approved row for the actual amount, unless adopted | never |
| company | Insert or adopt car expense | **no row** | never |
| owner | Insert or adopt car expense (owner already paid the vendor; still record the car cost unless Chris later says otherwise — default: still post the car expense so the owner ledger shows the repair) | no | never |

`who_paid = company` means Panamerica paid the vendor directly. No manager reimbursement.

There is no billing choice on the actual-approve form.

### 7.3 Adopt, do not double-post

Before insert, look for money already tied to the item:

1. Active `maintenance_links` with `link_type = 'expense'` whose `expenses.amount_cents` equals the approved actual and `car_id` matches.
2. `expense_request_entries.expense_id` for a manager request on this item.
3. `manager_reimbursements` already linked to the item, or with the same `request_id`.

If a matching car expense exists: **set `posted_expense_id` to that id. Do not INSERT another `expenses` row.**  
If `who_paid = manager` and a matching reimbursement exists: adopt it.  
If `who_paid = company`: do not create a reimbursement even if none exists.

Mismatch (linked expense amount ≠ actual): `409 linked_expense_mismatch`.

Retry of approve after success returns the posted ids (`alreadyApproved: true`) and inserts nothing.

### 7.4 Partial payments

Approving the actual creates the full reimbursement only when `who_paid = manager`. It does **not** create a payout. Allocation of an existing payout is bookkeeping only.

### 7.5 What posting never does

- Does not write `business_expenses`.
- Does not change trip income, statements, or owner payouts.
- Does not delete or rewrite an existing expense.
- Does not mark a manager as paid.

---

## 8. API routes

CSRF on session writes. Team writes: Bearer full token + `X-Agent-Name`. Missing pipeline schema: `409 migration_pending`.

### 8.1 Manager

| Method | Path | Body | Stage effect |
| --- | --- | --- | --- |
| POST | `/api/portal/manager/cars/:id/maintenance` | existing create; optional estimate | `needs_estimate` or approved/pending by threshold |
| POST | `/api/portal/manager/maintenance/:id/estimate` | `{ estimateCents, expectedVersion, confirmReapproval? }` | policy approve or `estimate_pending_owner`. Amount change requires `confirmReapproval: true` when a prior revision exists |
| POST | `/api/portal/manager/maintenance/:id/actual` | `{ amountCents, entryDate, whoPaid, note?, expectedVersion, idempotencyKey }` + receipt | `actual_pending_admin` |
| POST | `/api/portal/manager/maintenance/:id/actual/withdraw` | `{ expectedVersion }` | back to `estimate_approved` if still pending |
| GET | `/api/portal/manager/maintenance/:id` | | includes `pipeline` |

Work start without an approved current estimate: `409 estimate_not_approved` (or `estimate_required` if none submitted).  
`/manager/expenses/` stays for **non-maintenance** categories. Maintenance category returns `409 use_maintenance_item` once the flag is on. Inline unplanned maintenance is refused.

### 8.2 Owner

Keep owner approve/decline. After flag: approve sets round `approved` and stage `estimate_approved`. No admin countersign. Owner still sees only revisions with `estimate_cents > 30000`.

### 8.3 Admin

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/portal/admin/maintenance-approvals` | Owner-pending estimates, plus **auto-approved, FYI** notices for under-threshold estimates |
| POST | `/api/portal/admin/maintenance/:id/flag` | `{ note }` non-blocking flag on an auto-approved estimate |
| PR 0 route | admin owner-step override | Existing PR 0 contract |
| GET | `/api/portal/admin/maintenance-actuals?status=pending` | Actual queue |
| POST | `/api/portal/admin/maintenance/:id/actual/approve` | `{ revision, expectedVersion, summaryHash, idempotencyKey }` — no billing field |
| POST | `/api/portal/admin/maintenance/:id/actual/decline` | `{ revision, reason, expectedVersion }` |
| POST | `/api/portal/admin/managers/:id/reimbursement-allocations` | `{ reimbursementId, payoutId, amountCents }` |

Remove admin estimate approve/decline for new pipeline rounds. Legacy `POST /admin/maintenance/:id/approve` remains only until in-flight `pending_admin` rows are mapped.

Admin `record-expense` on a maintenance item returns `409 use_pipeline_actual` once the flag is on.

### 8.4 Team (Helm), after PR 188

Reads: PR 188 as-is. Later additive fields on `GET .../approval`: `stage`, `nextStep`, `approvedBy`, actual status, posted ids, reimbursement paid/due.

Writes, **full token only**, admin-step items only:

| Method | Path | Required body fields |
| --- | --- | --- |
| POST | `/api/portal/team/maintenance/:id/actual/approve` | `revision`, `permissionNote`, `idempotencyKey` |
| POST | `/api/portal/team/maintenance/:id/actual/decline` | `revision`, `reason`, `permissionNote` |

No team estimate approve. No team owner-step override. `estimate_pending_owner` → `409 owner_step_requires_admin_override`.

`permissionNote`: required, 1–1000 chars, no PII, must quote Chris’s item-specific OK. Actor = connector + `X-Agent-Name`.

MCP: `panam_approve_maintenance_actual`, `panam_decline_maintenance_actual`.

---

## 9. UI per stage

Manager item page: one primary button. Notes and attachments stay available and do not restart approval.

| Stage | Manager UI |
| --- | --- |
| `needs_estimate` | Primary: Submit estimate. Copy: $300.00 or under unlocks work immediately; over $300.00 needs owner approval first. Work controls disabled. |
| `estimate_pending_owner` | Waiting for owner approval of $X. Work paused. Amount edit shows the restart warning. |
| `estimate_approved` | Show approved $X and whether it was owner, override, or under-threshold policy. Work enabled. Primary after work: Submit actual expense. Amount edit shows the restart warning. If the new amount will exceed $300, warning also says work will pause for owner approval. |
| `reapproval_required` | Warning with old and new amounts. Primary: Submit revised estimate. Work paused. Actual locked. |
| `actual_pending_admin` | Show submitted actual, receipt, who paid. Waiting for admin. |
| `actual_declined` | Reason. Primary: Resubmit actual. |
| `posted` | Car expense, reimbursement amount if manager paid, paid, due. If company paid, say no reimbursement. |
| `canceled` | Canceled. |

Admin:

- Queue: owner-pending estimates; **auto-approved, FYI** list with optional Flag; actuals awaiting approval.
- Actual queue: amount vs approved estimate and band, receipt, who paid, linked-expense warning if a car expense is already on the item.
- No billing radio. No “record expense without estimate”.

---

## 10. Migration mapping (existing items)

Schema apply inserts no pipeline rows. Operator-run backfill, flag still off, writes `maintenance_pipeline` from current facts. Re-runnable. Does not insert expenses, reimbursements, or payouts. Does not create approval rounds for items that have none.

In-progress items migrate into the new stages **as-is**: keep the current round’s meaning, remapped onto the new stage names.

### 10.1 Exact mapping rules

Evaluate in order. First match wins.

| # | Current facts | New stage | Money action |
| --- | --- | --- | --- |
| M1 | `status = 'canceled'` | `canceled` | none |
| M2 | No round, `estimate_cents` IS NULL | `needs_estimate` | none |
| M3 | No round, `estimate_cents` IS NOT NULL | `needs_estimate` | **do not backfill a round**. Manager must submit the estimate through the pipeline |
| M4 | Latest round `pending_owner` | `estimate_pending_owner` | none |
| M5 | Latest round `pending_admin` and amount ≤ 30000 and owner never decided | `estimate_approved`, `approved_by = policy:under_threshold`, FYI notice | none. Admin estimate gate is gone |
| M6 | Latest round `pending_admin` and `owner_decided_at` IS NOT NULL | `estimate_approved`, `approved_by = owner` | none. Countersign dropped |
| M7 | Latest round `declined` | `needs_estimate` (decline reason kept on the round) | none |
| M8 | Latest round `approved`, item amount equals round amount, no pending request, not posted | `estimate_approved` | none |
| M8b | Latest round `approved`, item amount differs | `reapproval_required` | none |
| M9 | Latest round `approved`, pending manager request linked | `actual_pending_admin`. Insert `maintenance_actuals` from the request (`who_paid = manager`) | none until actual approval |
| M10 | Approved manager request, reimbursement exists, `expense_id` set | `posted`. Adopt those ids | **do not insert** |
| M11 | Approved manager request, reimbursement exists, no car expense (legacy internal) | `actual_pending_admin` if still pending; if already approved historically, `posted` with reimbursement adopted and **no** new car expense during backfill | do not invent a car expense in the mapper |
| M12 | Active link to car expense E, latest round not approved | keep M4–M7 stage. Flag `linkedExpenseId` | do not insert |
| M13 | Active link to car expense E, latest round approved, no reimbursement | `estimate_approved` with `linkedExpenseId` | later actual approval adopts E |
| M14 | `unplanned = 1` still open | map by the round’s current status using M4–M8. Do not keep a special unplanned path | none |
| M15 | Latest round `superseded` only | use latest revision | none |

Never map a pending estimate to `posted` just because an expense link exists.

### 10.2 Item 45 (Optima)

Item 45 is cleared with the PR 0 admin override as a one-off. No special migration path. After override, backfill uses the same rules as any other item. Later actual approval adopts expense #36 so it is not posted twice. Mapper writes no money rows.

---

## 11. Audit

Every pipeline mutation writes one `maintenance_item_events` row in the same batch.

Under-threshold auto-approve event `changes` include `estimateCents`, `approvedBy: policy:under_threshold`, and `rule: estimate_cents<=30000`.

Team actual decisions also insert `team_write_log` with `permission_note`.

PR 0 override audit stays on PR 0’s path.

Admin FYI notices are queue rows, not a second approval.

---

## 12. Feature flag

`portal_settings` key `maintenance_gated_pipeline` = `0` or `1`. Default off.

- Off: current 0052 + FE-25, plus PR 0, except optional hotfix A.
- On: pipeline UI, auto-approve ≤ $300, actual routes, posting rules, team actual writes.
- Backfill may run while the flag is off.

---

## 13. Tests plan

Implementation PRs add tests next to the existing portal suite. No tests ship in this design PR.

### 13.1 Estimate threshold and auto-approve

| Case | Expect |
| --- | --- |
| Submit $300.00 | `estimate_approved`, `approved_by = policy:under_threshold`, work unlocks, admin FYI, no owner queue row |
| Submit $300.01 | `estimate_pending_owner`, work locked |
| Submit $0.00 | policy auto-approve |
| Work start with no estimate | `409 estimate_required` |
| Work start on $803 pending owner | `409 estimate_not_approved` |
| Owner approve $803 | `estimate_approved`, no admin countersign |
| Admin estimate approve on pending owner | refused; PR 0 override is the admin path |
| Admin flag on auto-approved item | note stored; stage unchanged; work still allowed |

### 13.2 Amount changes

| Case | Expect |
| --- | --- |
| Policy-approved $250, submit $250 | no new round |
| Policy-approved $250, submit $200 with confirm | policy auto-approve $200 |
| Policy-approved $250, submit $301 with confirm | `estimate_pending_owner`, work pauses |
| Owner-approved $803, submit $790 with confirm | `estimate_pending_owner` again |
| Owner-approved $803, submit $250 with confirm | `estimate_pending_owner` (owner re-approves the new number) |
| Note or invoice attach, amount unchanged | no restart |
| PATCH `estimateCents` after flag | refused |

### 13.3 Actual overrun band

| Case | Expect |
| --- | --- |
| Approved $300, actual $330 | admin actual queue, no estimate re-approval |
| Approved $300, actual $330.01 | `reapproval_required` |
| Approved $803, actual $853 | admin actual queue |
| Approved $803, actual $853.01 | `reapproval_required`, then owner |
| Approved $250 policy, actual $280 | band is min($50, $25) = $25, so $275 max; $280 reopens estimate; revised $280 still ≤ $300 so policy auto-approves |

### 13.4 Actuals, posting, team

- Actual submit before approved estimate → locked.
- Approve always inserts or adopts a car expense. Never writes `business_expenses`. No billing field.
- `who_paid = company` → car expense, no reimbursement.
- `who_paid = manager` → car expense + reimbursement.
- Matching linked expense adopted; retry inserts nothing.
- Team actual approve without `permissionNote` refused.
- Team estimate approve refused.
- Unplanned inline maintenance refused.
- Admin `record-expense` refused when flag on.

### 13.5 Migration mapper

- Dry-run writes nothing.
- M3 does not create a round.
- M5 maps ≤ $300 `pending_admin` to policy-approved.
- M6 maps owner-decided `pending_admin` to `estimate_approved`.
- Item 45 is not a special mapper branch.
- Mapper inserts no money rows.

### 13.6 PR 0

Pipeline tests call the landed PR 0 override. They do not re-specify PR 0’s own unit tests.

---

## 14. Remaining implementation notes (not Chris decisions)

These are engineering choices for the implementation PRs, not product questions:

1. Work-pause write when an approved job’s amount changes to a number that needs owner approval: refuse progress writes vs move status to `quoted`.
2. `who_paid = owner`: this design still posts the car expense so the owner ledger shows the repair.
3. Connector PATCH of `estimateCents` after the flag: refuse, same as manager PATCH.

---

## 15. PR slicing plan

Small, reversible PRs. Flag default off unless noted.

| Slice | What | Migration | Flag | Reversible by |
| --- | --- | --- | --- | --- |
| **This PR** | This design doc only | none | n/a | close PR |
| **PR 0** | Admin-only owner-step override. Clears item 45 | whatever PR 0 needs | n/a | revert PR 0 |
| **PR 188** (merged) | Team GET files, approval state, pending expense list | none | n/a | revert PR |
| **A. Amount-change confirm** | Any amount change requires warning + `confirmReapproval`. Notes/attachments do not restart | none | optional | revert |
| **B. Schema** | 0054 + 0055. No override table. No billing columns | **0054, 0055** | n/a | drop new tables |
| **C. Read model** | Item GET returns `pipeline` | needs B | off | revert |
| **D. Estimate gate** | Policy auto-approve ≤ $300. Owner final > $300. Amount-change and work-pause rules. Uses PR 0 | needs B and PR 0 | on with flag | flag off |
| **E. Manager actual UI** | One next step. No unplanned path. Hide maintenance on `/manager/expenses/` | needs B | same flag | flag off |
| **F. Admin actual queue + posting** | Always car expense. Reimbursement only if manager paid. Adopt existing expense. Allocation UI. FYI + flag | needs B | same flag | flag off |
| **G. Backfill mapper** | Section 10. No M3 round backfill. Item 45 not special | none beyond B | flag off | delete mapper rows |
| **H. Team actual writes + MCP** | Section 8.4. Depends on 188 | needs 0055 | same flag | flag off |
| **I. Flag on** | After G dry-run | none | on | flag off |

Do not apply pipeline migrations from CI or from the implementation PR.

---

## 16. Source index

- Estimate chain: `lib/portal/maintenance-approval-chain.ts`, `migrations/0052_maintenance_approval_chain.sql`
- Owner queue: `lib/portal/owner-maintenance-approval.ts`
- Item PATCH restart: `lib/portal/maintenance-routes.ts`
- Manager expenses: `lib/portal/manager-expense-requests.ts`
- Manager ledger: `lib/portal/manager-ledger.ts`
- Car expenses: `migrations/0005_trips_expenses.sql`
- Item files: `migrations/0048_maintenance_item_files.sql`
- Team reads: PR 188, `docs/team-connector.md`
- Agreement: `content/agreements/management-agreement.md` Section 7
- PR 0: admin owner-step override
