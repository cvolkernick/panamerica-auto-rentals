/**
 * Maintenance Estimate Approval Chain (migration 0052).
 *
 * Fixed $300.00 threshold (30000 cents):
 *   - Estimates > $300.00: pending_owner -> (owner approves) -> pending_admin -> (admin approves) -> approved
 *   - Estimates <= $300.00: pending_admin -> (admin approves) -> approved (skips owner completely)
 *   - Either decline (with required reason) -> declined (returned to manager to revise & resubmit or cancel)
 *
 * Overrun rule: re-approval required when cumulative actual cost exceeds the approved estimate by
 * more than 15% OR more than $100.00, whichever comes first, OR when a job approved at <= $300.00
 * exceeds $300.00 (crosses threshold -> requires owner + admin approval).
 *
 * Owner visibility: an owner sees nothing of an open maintenance item until its latest round has
 * estimate_cents > 30000, cars.owner_id = viewer, and round.owner_id = viewer.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { json, readJson, validationError } from "./http";
import {
  buildMaintenanceEvent,
  isOpenStatus,
  maintenanceCarLabel,
  OPEN_MAINTENANCE_STATUSES,
  type MaintenanceActor,
  type MaintenanceCategory,
  type MaintenanceImpact,
  type MaintenancePriority,
  type MaintenanceStatus,
} from "./maintenance";
import { loadMaintenanceFilesForItems } from "./maintenance-files";
import {
  notifyAdminApprovalRequested,
  notifyAdminApprovedGoAhead,
  notifyAdminDeclined,
  notifyOwnerApprovalRequested,
} from "./notifications/maintenance";
import { ownerCarWindows } from "./owner-car-windows";
import { noteLooksLikePii } from "./team-guard";
import type {
  AdminMaintenanceApprovalJson,
  AdminMaintenanceApprovalListJson,
  ApprovalRoundStatus,
  MaintenanceApprovalRoundJson,
  OwnerApprovalStatus,
} from "./types";

export const APPROVAL_THRESHOLD_CENTS = 30000; // $300.00 fixed
export const MAX_ESTIMATE_CENTS = 5000000; // $50,000.00
export const OVERRUN_PERCENT = 15;
export const OVERRUN_CENTS = 10000; // $100.00
export const OWNER_STEP_OVERRIDE_REASON_MIN = 10;
export const OWNER_STEP_OVERRIDE_REASON_MAX = 500;

const ADMIN_APPROVALS_LIST_PATH = "/api/portal/admin/maintenance-approvals";
const ADMIN_APPROVE_DECLINE_RE = /^\/api\/portal\/admin\/maintenance\/([1-9]\d*)\/(approve|decline)$/;
const ADMIN_OVERRIDE_OWNER_RE =
  /^\/api\/portal\/admin\/maintenance\/([1-9]\d*)\/override-owner-approval$/;

export type ApprovalRoundRow = {
  id: number;
  item_id: number;
  revision: number;
  estimate_cents: number;
  owner_id: number;
  status: ApprovalRoundStatus;
  submitted_by: number;
  owner_decided_by: number | null;
  owner_decided_at: string | null;
  admin_decided_by: number | null;
  admin_decided_at: string | null;
  decline_reason: string | null;
  created_at: string;
};

export type OverrunCheck = {
  overrun: boolean;
  overByCents: number;
  exceedsPercent: boolean;
  exceedsDollars: boolean;
  crossesThreshold: boolean;
  reason: string | null;
};

/**
 * Overrun threshold: strictly more than 15% over OR strictly more than $100 over, whichever
 * comes first; plus crossing $300 when approved at <= $300.
 */
export function evaluateOverrun(
  approvedEstimateCents: number,
  cumulativeActualCents: number
): OverrunCheck {
  const overByCents = cumulativeActualCents - approvedEstimateCents;
  const exceedsPercent = overByCents > 0 && overByCents * 100 > approvedEstimateCents * OVERRUN_PERCENT;
  const exceedsDollars = overByCents > OVERRUN_CENTS;
  const crossesThreshold =
    approvedEstimateCents <= APPROVAL_THRESHOLD_CENTS &&
    cumulativeActualCents > APPROVAL_THRESHOLD_CENTS;
  const overrun = exceedsPercent || exceedsDollars || crossesThreshold;
  let reason: string | null = null;
  if (crossesThreshold) {
    reason = "Actual cost exceeds $300.00 on an item approved at $300.00 or less; owner and admin re-approval is required.";
  } else if (exceedsDollars && exceedsPercent) {
    reason = "Actual cost exceeds the approved estimate by more than 15% and more than $100.00; re-approval is required.";
  } else if (exceedsDollars) {
    reason = "Actual cost exceeds the approved estimate by more than $100.00; re-approval is required.";
  } else if (exceedsPercent) {
    reason = "Actual cost exceeds the approved estimate by more than 15%; re-approval is required.";
  }
  return { overrun, overByCents, exceedsPercent, exceedsDollars, crossesThreshold, reason };
}

export function roundToJson(row: ApprovalRoundRow): MaintenanceApprovalRoundJson {
  return {
    id: Number(row.id),
    itemId: Number(row.item_id),
    revision: Number(row.revision),
    estimateCents: Number(row.estimate_cents),
    ownerId: Number(row.owner_id),
    status: row.status,
    submittedBy: Number(row.submitted_by),
    ownerDecidedBy: row.owner_decided_by === null ? null : Number(row.owner_decided_by),
    ownerDecidedAt: row.owner_decided_at,
    adminDecidedBy: row.admin_decided_by === null ? null : Number(row.admin_decided_by),
    adminDecidedAt: row.admin_decided_at,
    declineReason: row.decline_reason,
    createdAt: row.created_at,
  };
}

export function mapRoundStatusToOwnerApprovalStatus(
  round: ApprovalRoundRow | null
): OwnerApprovalStatus | null {
  if (!round) return null;
  if (round.status === "superseded") return null;
  return round.status;
}

export function isMissingApprovalChainSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no such table:s*maintenance_approval_rounds|no such column:s*maintenance_item_id/i.test(
    message
  );
}

export function approvalChainMigrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

export async function approvalChainSchemaReady(db: PortalD1): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'maintenance_approval_rounds'"
    )
    .first<{ n: number }>();
  return Number(row?.n ?? 0) === 1;
}

async function runBatch(db: PortalD1, statements: D1Prepared[]): Promise<unknown[]> {
  if (typeof db.batch !== "function") {
    const out = [];
    for (const s of statements) out.push(await s.run());
    return out;
  }
  return db.batch(statements);
}

const ROUND_COLS =
  "id, item_id, revision, estimate_cents, owner_id, status, submitted_by, owner_decided_by, owner_decided_at, admin_decided_by, admin_decided_at, decline_reason, created_at";

export async function loadApprovalRounds(db: PortalD1, itemId: number): Promise<ApprovalRoundRow[]> {
  try {
    return (
      await db
        .prepare(`SELECT ${ROUND_COLS} FROM maintenance_approval_rounds WHERE item_id = ? ORDER BY revision ASC`)
        .bind(itemId)
        .all<ApprovalRoundRow>()
    ).results;
  } catch (error) {
    if (isMissingApprovalChainSchema(error)) return [];
    throw error;
  }
}

export async function loadLatestRound(
  db: PortalD1,
  itemId: number
): Promise<ApprovalRoundRow | null> {
  try {
    return await db
      .prepare(
        `SELECT ${ROUND_COLS} FROM maintenance_approval_rounds WHERE item_id = ? ORDER BY revision DESC LIMIT 1`
      )
      .bind(itemId)
      .first<ApprovalRoundRow>();
  } catch (error) {
    if (isMissingApprovalChainSchema(error)) return null;
    throw error;
  }
}

export async function loadLatestRoundsMap(
  db: PortalD1,
  itemIds: number[]
): Promise<Map<number, ApprovalRoundRow>> {
  const map = new Map<number, ApprovalRoundRow>();
  if (itemIds.length === 0) return map;
  try {
    const placeholders = itemIds.map(() => "?").join(", ");
    const rows = (
      await db
        .prepare(
          `SELECT r.${ROUND_COLS.split(", ").join(", r.")}
             FROM maintenance_approval_rounds r
             JOIN (
               SELECT item_id, MAX(revision) AS max_rev
                 FROM maintenance_approval_rounds
                WHERE item_id IN (${placeholders})
                GROUP BY item_id
             ) latest ON latest.item_id = r.item_id AND latest.max_rev = r.revision`
        )
        .bind(...itemIds)
        .all<ApprovalRoundRow>()
    ).results;
    for (const row of rows) {
      map.set(Number(row.item_id), row);
    }
  } catch (error) {
    if (isMissingApprovalChainSchema(error)) return map;
    throw error;
  }
  return map;
}

/**
 * Sum all live expenses and pending/approved/committed expense_request_entries associated with
 * a maintenance item, combining both expense_request_entries.maintenance_item_id and active
 * maintenance_links without double-counting any entry or expense.
 */
export async function loadCumulativeMaintenanceCostCents(
  db: PortalD1,
  itemId: number,
  excludeRequestId?: number
): Promise<number> {
  const seenExpenseIds = new Set<number>();
  const seenEntryIds = new Set<number>();
  let total = 0;

  // 1. Entries linked via expense_request_entries.maintenance_item_id or maintenance_links
  try {
    const entries = (
      await db
        .prepare(
          `SELECT DISTINCT e.id, e.request_id, e.amount_cents, e.expense_id, e.decision, r.status AS request_status
             FROM expense_request_entries e
             JOIN expense_requests r ON r.id = e.request_id
            WHERE (
                    e.maintenance_item_id = ?
                    OR EXISTS (
                      SELECT 1 FROM maintenance_links l
                       WHERE l.item_id = ? AND l.link_type = 'expense_request_entry'
                         AND l.target_id = e.id AND l.unlinked_at IS NULL
                    )
                  )
              AND r.status IN ('pending', 'approved', 'committed')
              AND e.decision <> 'declined'`
        )
        .bind(itemId, itemId)
        .all<{
          id: number;
          request_id: number;
          amount_cents: number;
          expense_id: number | null;
          decision: string;
          request_status: string;
        }>()
    ).results;

    for (const entry of entries) {
      if (excludeRequestId !== undefined && Number(entry.request_id) === excludeRequestId) continue;
      if (seenEntryIds.has(Number(entry.id))) continue;
      seenEntryIds.add(Number(entry.id));
      total += Number(entry.amount_cents);
      if (entry.expense_id !== null && entry.expense_id !== undefined) {
        seenExpenseIds.add(Number(entry.expense_id));
      }
    }
  } catch (error) {
    if (!isMissingApprovalChainSchema(error)) throw error;
  }

  // 2. Direct expenses linked via maintenance_links (not already counted via an entry above)
  const expenses = (
    await db
      .prepare(
        `SELECT DISTINCT ex.id, ex.amount_cents
           FROM maintenance_links l
           JOIN expenses ex ON ex.id = l.target_id
          WHERE l.item_id = ? AND l.link_type = 'expense' AND l.unlinked_at IS NULL`
      )
      .bind(itemId)
      .all<{ id: number; amount_cents: number }>()
  ).results;

  for (const ex of expenses) {
    if (seenExpenseIds.has(Number(ex.id))) continue;
    seenExpenseIds.add(Number(ex.id));
    total += Number(ex.amount_cents);
  }

  return total;
}

/**
 * Single server-side visibility check for an owner:
 *  - Completed item: visible if completed_date falls inside one of the owner's car windows.
 *  - Open item: visible ONLY if cars.owner_id === ownerId AND latest approval round has
 *    estimate_cents > 30000 AND round.owner_id === ownerId.
 *  - Canceled or missing item: hidden.
 */
export async function isMaintenanceItemVisibleToOwner(
  db: PortalD1,
  itemId: number,
  ownerId: number
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT i.id, i.car_id, i.status, i.completed_date, c.owner_id AS car_owner_id
         FROM maintenance_items i
         JOIN cars c ON c.id = i.car_id
        WHERE i.id = ?`
    )
    .bind(itemId)
    .first<{
      id: number;
      car_id: number;
      status: MaintenanceStatus;
      completed_date: string | null;
      car_owner_id: number;
    }>();
  if (!row) return false;

  if (row.status === "completed") {
    if (!row.completed_date) return false;
    const windows = await ownerCarWindows(db, ownerId);
    return windows.some(
      (w) =>
        w.carId === Number(row.car_id) &&
        row.completed_date! >= w.start &&
        (w.end === null || row.completed_date! < w.end)
    );
  }

  if (row.status === "canceled") return false;
  if (Number(row.car_owner_id) !== ownerId) return false;

  const round = await loadLatestRound(db, itemId);
  if (!round) return false;
  return (
    Number(round.owner_id) === ownerId &&
    Number(round.estimate_cents) > APPROVAL_THRESHOLD_CENTS
  );
}

export type WorkGateResult =
  | { ok: true; round: ApprovalRoundRow }
  | { ok: false; reason: string; detail: string };

/**
 * Gate for transitioning a maintenance item to in_progress or completed, or recording an expense.
 * No P0 or admin override: every piece of work requires an approved current round for the car's
 * current owner and matching estimate, without an unapproved overrun.
 */
export async function checkWorkApprovalGate(
  db: PortalD1,
  itemId: number,
  carId: number,
  estimateCents: number | null,
  actualCents: number | null
): Promise<WorkGateResult> {
  if (!(await approvalChainSchemaReady(db))) {
    return { ok: false, reason: "migration_pending", detail: "Approval chain migration 0052 is pending." };
  }
  const car = await db
    .prepare("SELECT owner_id FROM cars WHERE id = ?")
    .bind(carId)
    .first<{ owner_id: number }>();
  if (!car) {
    return { ok: false, reason: "not_found", detail: "Car not found." };
  }
  const round = await loadLatestRound(db, itemId);
  if (!round || round.status !== "approved") {
    return {
      ok: false,
      reason: "approval_required",
      detail: "Submit an estimate and obtain required approval before starting or completing work.",
    };
  }
  if (Number(round.owner_id) !== Number(car.owner_id)) {
    return {
      ok: false,
      reason: "owner_changed_reapproval_required",
      detail: "The car changed owners since approval; submit a new estimate for approval.",
    };
  }
  if (estimateCents === null || Number(round.estimate_cents) !== estimateCents) {
    return {
      ok: false,
      reason: "estimate_changed_reapproval_required",
      detail: "The estimate changed after approval; submit the updated estimate for approval.",
    };
  }
  if (actualCents !== null) {
    const check = evaluateOverrun(Number(round.estimate_cents), actualCents);
    if (check.overrun) {
      return {
        ok: false,
        reason: "overrun_requires_reapproval",
        detail: check.reason ?? "Actual cost exceeds the approved estimate; re-approval is required.",
      };
    }
  }
  return { ok: true, round };
}

/**
 * Compute statements to supersede active rounds and insert a fresh revision for an estimate.
 */
export async function buildNewApprovalRoundStatements(
  db: PortalD1,
  input: {
    itemId: number;
    carId: number;
    estimateCents: number;
    submittedBy: number;
    now: string;
  }
): Promise<{
  ok: true;
  revision: number;
  status: "pending_owner" | "pending_admin";
  ownerId: number;
  statements: D1Prepared[];
} | { ok: false; reason: string }> {
  if (!(await approvalChainSchemaReady(db))) {
    return { ok: false, reason: "migration_pending" };
  }
  const car = await db
    .prepare("SELECT owner_id FROM cars WHERE id = ?")
    .bind(input.carId)
    .first<{ owner_id: number }>();
  if (!car) return { ok: false, reason: "car_not_found" };

  const latest = await loadLatestRound(db, input.itemId);
  const revision = latest ? Number(latest.revision) + 1 : 1;
  const status: "pending_owner" | "pending_admin" =
    input.estimateCents > APPROVAL_THRESHOLD_CENTS ? "pending_owner" : "pending_admin";

  const statements: D1Prepared[] = [
    db
      .prepare(
        `UPDATE maintenance_approval_rounds
            SET status = 'superseded'
          WHERE item_id = ? AND status IN ('pending_owner', 'pending_admin', 'approved')`
      )
      .bind(input.itemId),
    db
      .prepare(
        `INSERT INTO maintenance_approval_rounds
           (item_id, revision, estimate_cents, owner_id, status, submitted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        input.itemId,
        revision,
        input.estimateCents,
        Number(car.owner_id),
        status,
        input.submittedBy,
        input.now
      ),
  ];

  return { ok: true, revision, status, ownerId: Number(car.owner_id), statements };
}

export async function supersedeActiveRounds(
  db: PortalD1,
  itemId: number,
  options?: { includeApproved?: boolean }
): Promise<void> {
  if (!(await approvalChainSchemaReady(db))) return;
  const statuses = options?.includeApproved
    ? "('pending_owner', 'pending_admin', 'approved')"
    : "('pending_owner', 'pending_admin')";
  await db
    .prepare(
      `UPDATE maintenance_approval_rounds
          SET status = 'superseded'
        WHERE item_id = ? AND status IN ${statuses}`
    )
    .bind(itemId)
    .run();
}

export function parseEstimateSubmission(
  value: unknown
):
  | { ok: true; estimateCents: number; expectedVersion: number }
  | { ok: false; fields: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, fields: { body: "Send a JSON object with estimateCents and expectedVersion." } };
  }
  const body = value as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const est = body.estimateCents;
  if (typeof est !== "number" || !Number.isInteger(est) || est < 0 || est > MAX_ESTIMATE_CENTS) {
    fields.estimateCents = "Enter a whole cent amount between $0.00 and $50,000.00.";
  }
  const ver = body.expectedVersion;
  if (typeof ver !== "number" || !Number.isInteger(ver) || ver < 1) {
    fields.expectedVersion = "Send the item version you read.";
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, estimateCents: est as number, expectedVersion: ver as number };
}

export function parseRevisionDecision(
  value: unknown,
  requireReason: boolean
):
  | { ok: true; revision: number; reason: string | null }
  | { ok: false; fields: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      ok: false,
      fields: requireReason
        ? { revision: "Send the revision number.", reason: "Enter a decline reason." }
        : { revision: "Send the revision number." },
    };
  }
  const body = value as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const rev = body.revision;
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1) {
    fields.revision = "Send the approval revision number.";
  }
  let reason: string | null = null;
  if (requireReason) {
    if (typeof body.reason !== "string" || body.reason.trim().length === 0) {
      fields.reason = "A decline reason is required.";
    } else if (body.reason.trim().length > 500) {
      fields.reason = "Keep the decline reason at 500 characters or fewer.";
    } else {
      reason = body.reason.trim();
    }
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, revision: rev as number, reason };
}

export function parseOwnerStepOverride(
  value: unknown
):
  | { ok: true; revision: number; reason: string }
  | { ok: false; fields: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      ok: false,
      fields: {
        revision: "Send the revision number.",
        reason: "Enter a reason for overriding owner approval.",
      },
    };
  }
  const body = value as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const rev = body.revision;
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1) {
    fields.revision = "Send the approval revision number.";
  }
  let reason = "";
  if (typeof body.reason !== "string" || body.reason.trim().length === 0) {
    fields.reason = "A reason is required to override owner approval.";
  } else {
    // Textareas send newlines. Collapse all whitespace so the audit JSON stays a single line.
    reason = body.reason.replace(/\s+/g, " ").trim();
    if (reason.length === 0) {
      fields.reason = "A reason is required to override owner approval.";
    } else if (reason.length < OWNER_STEP_OVERRIDE_REASON_MIN) {
      fields.reason = `Enter a reason of at least ${OWNER_STEP_OVERRIDE_REASON_MIN} characters.`;
    } else if (reason.length > OWNER_STEP_OVERRIDE_REASON_MAX) {
      fields.reason = `Keep the override reason at ${OWNER_STEP_OVERRIDE_REASON_MAX} characters or fewer.`;
    } else if (noteLooksLikePii(reason)) {
      fields.reason = "Leave out emails and phone numbers.";
    }
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, revision: rev as number, reason };
}

/**
 * POST /api/portal/{manager,admin}/maintenance/:id/estimate
 * Submits a new estimate revision, moves item to quoted (stopping in_progress work until
 * re-approved), writes the audit event, and sends the appropriate email after commit.
 */
export async function submitMaintenanceEstimate(
  request: Request,
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor,
  managerCars: Set<number> | null,
  env: PortalEnv | null
): Promise<Response> {
  if (actor.type === "connector") return json({ error: "not_found" }, 404);
  if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();

  const item = await db
    .prepare(
      "SELECT id, car_id, status, estimate_cents, version FROM maintenance_items WHERE id = ?"
    )
    .bind(itemId)
    .first<{
      id: number;
      car_id: number;
      status: MaintenanceStatus;
      estimate_cents: number | null;
      version: number;
    }>();
  if (!item || (managerCars && !managerCars.has(Number(item.car_id)))) {
    return json({ error: "not_found" }, 404);
  }
  if (!isOpenStatus(item.status)) {
    return json({ error: "conflict", reason: "item_not_open" }, 409);
  }

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseEstimateSubmission(body.value);
  if (!parsed.ok) return validationError(parsed.fields);

  if (parsed.expectedVersion !== Number(item.version)) {
    return json({ error: "conflict", reason: "stale" }, 409);
  }

  const nowDate = new Date();
  const now = nowDate.toISOString();
  const roundPlan = await buildNewApprovalRoundStatements(db, {
    itemId,
    carId: Number(item.car_id),
    estimateCents: parsed.estimateCents,
    submittedBy: actor.userId,
    now,
  });
  if (!roundPlan.ok) return json({ error: "conflict", reason: roundPlan.reason }, 409);

  const statusChanged = item.status !== "quoted";
  const changes: Record<string, [string | number | boolean | null, string | number | boolean | null]> = {
    estimateCents: [item.estimate_cents === null ? null : Number(item.estimate_cents), parsed.estimateCents],
    approvalRevision: [roundPlan.revision - 1 || null, roundPlan.revision],
    approvalStatus: [null, roundPlan.status],
  };

  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(item.car_id),
    action: statusChanged ? "status" : "update",
    actor,
    currentVersion: Number(item.version),
    fromStatus: statusChanged ? item.status : null,
    toStatus: statusChanged ? "quoted" : null,
    changes,
    now: nowDate,
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);

  const nextVersion = built.event.stamp.version;
  const results = await runBatch(db, [
    db
      .prepare(
        `UPDATE maintenance_items
            SET status = 'quoted', estimate_cents = ?, version = ?, updated_at = ?, updated_by = ?
          WHERE id = ? AND version = ?`
      )
      .bind(
        parsed.estimateCents,
        nextVersion,
        built.event.stamp.at,
        actor.userId,
        itemId,
        parsed.expectedVersion
      ),
    db
      .prepare(
        `INSERT INTO maintenance_item_events
           (item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
            action, from_status, to_status, changes, note_text, link_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
      )
      .bind(
        built.event.itemId,
        built.event.carId,
        built.event.at,
        built.event.actorType,
        built.event.actorUserId,
        built.event.actorManagerId,
        built.event.agentName,
        built.event.tokenScope,
        built.event.action,
        built.event.fromStatus,
        built.event.toStatus,
        built.event.changesJson,
        built.event.noteText,
        built.event.linkId,
        itemId,
        nextVersion
      ),
    ...roundPlan.statements,
  ]);

  const itemChanges = Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
  if (itemChanges !== 1) {
    return json({ error: "conflict", reason: "stale" }, 409);
  }

  // Post-commit notifications (never fail the transition)
  if (roundPlan.status === "pending_owner") {
    await notifyOwnerApprovalRequested(db, env, itemId, APPROVAL_THRESHOLD_CENTS);
  } else {
    await notifyAdminApprovalRequested(db, env, itemId, {
      ownerApproved: false,
      revision: roundPlan.revision,
    });
  }

  const savedRound = await loadLatestRound(db, itemId);
  return json({
    itemId,
    status: "quoted",
    estimateCents: parsed.estimateCents,
    version: nextVersion,
    approvalRound: savedRound ? roundToJson(savedRound) : null,
  });
}

type AdminQueueRow = {
  id: number;
  car_id: number;
  year: number;
  make: string;
  model: string;
  license_plate: string;
  title: string;
  description: string | null;
  category: MaintenanceCategory;
  priority: MaintenancePriority;
  rental_impact: MaintenanceImpact;
  status: MaintenanceStatus;
  vendor: string | null;
  actual_cents: number | null;
  due_date: string | null;
  scheduled_date: string | null;
  version: number;
  assignee_name: string | null;
  open_manager_name: string | null;
  revision: number;
  round_estimate_cents: number;
  round_status: ApprovalRoundStatus;
  owner_decided_at: string | null;
  admin_decided_at: string | null;
  decline_reason: string | null;
  round_created_at: string;
};

/**
/**
 * Admin maintenance approval queue and approve/decline/override routes:
 *   GET  /api/portal/admin/maintenance-approvals
 *   POST /api/portal/admin/maintenance/:id/approve   { revision }
 *   POST /api/portal/admin/maintenance/:id/decline   { revision, reason }
 *   POST /api/portal/admin/maintenance/:id/override-owner-approval  { revision, reason }
 *
 * Override records that the owner step is satisfied outside the portal and moves the current
 * pending_owner revision to pending_admin (the same next state as a real owner approval).
 * It does not insert expenses, ledger rows, or links, and it does not call the owner-approved
 * payment hook. After commit it emails admins that admin approval is requested, matching owner
 * approve. team_write_log is unused: maintenance audit stays on maintenance_item_events.
 */
export async function routeAdminMaintenanceApprovals(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number,
  env: PortalEnv | null = null
): Promise<Response | null> {
  if (path === ADMIN_APPROVALS_LIST_PATH) {
    if (method !== "GET" && method !== "HEAD") {
      return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();

    const rows = (
      await db
        .prepare(
          `SELECT i.id, i.car_id, c.year, c.make, c.model, c.license_plate,
                  i.title, i.description, i.category, i.priority, i.rental_impact, i.status,
                  i.vendor, i.actual_cents, i.due_date, i.scheduled_date, i.version,
                  am.name AS assignee_name, om.name AS open_manager_name,
                  r.revision, r.estimate_cents AS round_estimate_cents, r.status AS round_status,
                  r.owner_decided_at, r.admin_decided_at, r.decline_reason, r.created_at AS round_created_at
             FROM maintenance_approval_rounds r
             JOIN (
               SELECT item_id, MAX(revision) AS max_rev
                 FROM maintenance_approval_rounds
                GROUP BY item_id
             ) latest ON latest.item_id = r.item_id AND latest.max_rev = r.revision
             JOIN maintenance_items i ON i.id = r.item_id
             JOIN cars c ON c.id = i.car_id
             LEFT JOIN managers am ON am.id = i.assigned_manager_id
             LEFT JOIN (
               SELECT a2.car_id, m.name
                 FROM car_manager_assignments a2
                 JOIN managers m ON m.id = a2.manager_id
                WHERE a2.end_date IS NULL
             ) om ON om.car_id = i.car_id
            ORDER BY r.created_at DESC, i.id DESC`
        )
        .all<AdminQueueRow>()
    ).results;

    const filesByItem = await loadMaintenanceFilesForItems(
      db,
      rows.map((r) => Number(r.id))
    );

    const pending: AdminMaintenanceApprovalJson[] = [];
    const history: AdminMaintenanceApprovalJson[] = [];

    for (const row of rows) {
      const linkedTotalCents = await loadCumulativeMaintenanceCostCents(db, Number(row.id));
      const item: AdminMaintenanceApprovalJson = {
        id: Number(row.id),
        carId: Number(row.car_id),
        carLabel: maintenanceCarLabel({
          year: Number(row.year),
          make: row.make,
          model: row.model,
          licensePlate: row.license_plate,
        }),
        title: row.title,
        description: row.description,
        category: row.category,
        priority: row.priority,
        rentalImpact: row.rental_impact,
        maintenanceStatus: row.status,
        vendor: row.vendor,
        estimateCents: Number(row.round_estimate_cents),
        actualCents: row.actual_cents === null ? null : Number(row.actual_cents),
        linkedTotalCents,
        dueDate: row.due_date,
        scheduledDate: row.scheduled_date,
        managerName: row.assignee_name ?? row.open_manager_name ?? null,
        revision: Number(row.revision),
        roundStatus: row.round_status,
        ownerApprovedAt: row.owner_decided_at,
        adminDecidedAt: row.admin_decided_at,
        declineReason: row.decline_reason,
        createdAt: row.round_created_at,
        version: Number(row.version),
        files: filesByItem.get(Number(row.id)) ?? [],
      };
      if (row.round_status === "pending_admin" && isOpenStatus(row.status)) {
        pending.push(item);
      } else {
        history.push(item);
      }
    }

    const payload: AdminMaintenanceApprovalListJson = {
      thresholdCents: APPROVAL_THRESHOLD_CENTS,
      pending,
      history,
    };
    return json(payload);
  }

  const overrideMatch = ADMIN_OVERRIDE_OWNER_RE.exec(path);
  if (overrideMatch) {
    return overrideOwnerApproval(request, db, Number(overrideMatch[1]), method, actorId, env);
  }

  const match = ADMIN_APPROVE_DECLINE_RE.exec(path);
  if (!match) return null;
  if (method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }
  if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();

  const itemId = Number(match[1]);
  const action = match[2] as "approve" | "decline";

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseRevisionDecision(body.value, action === "decline");
  if (!parsed.ok) return validationError(parsed.fields);

  const item = await db
    .prepare("SELECT id, car_id, status, version FROM maintenance_items WHERE id = ?")
    .bind(itemId)
    .first<{ id: number; car_id: number; status: MaintenanceStatus; version: number }>();
  if (!item) return json({ error: "not_found" }, 404);
  if (!isOpenStatus(item.status)) {
    return json({ error: "conflict", reason: "item_not_open" }, 409);
  }

  const round = await loadLatestRound(db, itemId);
  if (!round) return json({ error: "conflict", reason: "no_estimate_submitted" }, 409);
  if (Number(round.revision) !== parsed.revision) {
    return json({ error: "conflict", reason: "stale_revision" }, 409);
  }
  if (round.status !== "pending_admin") {
    const reason =
      round.status === "pending_owner"
        ? "awaiting_owner_approval"
        : round.status === "approved"
          ? "already_approved"
          : round.status === "declined"
            ? "already_declined"
            : "not_pending_admin";
    return json({ error: "conflict", reason }, 409);
  }

  const nowDate = new Date();
  const now = nowDate.toISOString();
  const nextRoundStatus = action === "approve" ? "approved" : "declined";
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(item.car_id),
    action: "update",
    actor: { type: "admin", userId: actorId },
    currentVersion: Number(item.version),
    changes: {
      approvalRevision: [Number(round.revision), Number(round.revision)],
      approvalStatus: ["pending_admin", nextRoundStatus],
      ...(parsed.reason ? { adminDeclineReason: [null, parsed.reason] } : {}),
    },
    now: nowDate,
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);

  const nextVersion = built.event.stamp.version;
  const updateRoundStmt =
    action === "approve"
      ? db
          .prepare(
            `UPDATE maintenance_approval_rounds
                SET status = 'approved', admin_decided_by = ?, admin_decided_at = ?
              WHERE id = ? AND revision = ? AND status = 'pending_admin'`
          )
          .bind(actorId, now, Number(round.id), parsed.revision)
      : db
          .prepare(
            `UPDATE maintenance_approval_rounds
                SET status = 'declined', admin_decided_by = ?, admin_decided_at = ?, decline_reason = ?
              WHERE id = ? AND revision = ? AND status = 'pending_admin'`
          )
          .bind(actorId, now, parsed.reason, Number(round.id), parsed.revision);

  const results = await runBatch(db, [
    updateRoundStmt,
    db
      .prepare(
        `UPDATE maintenance_items
            SET version = ?, updated_at = ?, updated_by = ?
          WHERE id = ? AND version = ?
            AND EXISTS (SELECT 1 FROM maintenance_approval_rounds WHERE id = ? AND status = ?)`
      )
      .bind(nextVersion, built.event.stamp.at, actorId, itemId, Number(item.version), Number(round.id), nextRoundStatus),
    db
      .prepare(
        `INSERT INTO maintenance_item_events
           (item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
            action, from_status, to_status, changes, note_text, link_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)`
      )
      .bind(
        built.event.itemId,
        built.event.carId,
        built.event.at,
        built.event.actorType,
        built.event.actorUserId,
        built.event.actorManagerId,
        built.event.agentName,
        built.event.tokenScope,
        built.event.action,
        built.event.fromStatus,
        built.event.toStatus,
        built.event.changesJson,
        built.event.noteText,
        built.event.linkId,
        itemId,
        nextVersion
      ),
  ]);

  const roundChanges = Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
  if (roundChanges !== 1) {
    return json({ error: "conflict", reason: "already_decided" }, 409);
  }

  // Post-commit notifications
  if (action === "approve") {
    await notifyAdminApprovedGoAhead(db, env, itemId, parsed.revision);
  } else if (parsed.reason) {
    await notifyAdminDeclined(db, env, itemId, parsed.reason, parsed.revision);
  }

  const savedRound = await loadLatestRound(db, itemId);
  return json({
    itemId,
    version: nextVersion,
    approvalRound: savedRound ? roundToJson(savedRound) : null,
  });
}

/**
 * Admin-only stand-in for the owner step. Caller (routeAdmin) already required an admin session.
 * Moves the current pending_owner revision to pending_admin. Does not create money rows.
 */
async function overrideOwnerApproval(
  request: Request,
  db: PortalD1,
  itemId: number,
  method: string,
  actorId: number,
  env: PortalEnv | null
): Promise<Response> {
  if (method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }
  if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseOwnerStepOverride(body.value);
  if (!parsed.ok) return validationError(parsed.fields);

  const item = await db
    .prepare("SELECT id, car_id, status, version FROM maintenance_items WHERE id = ?")
    .bind(itemId)
    .first<{ id: number; car_id: number; status: MaintenanceStatus; version: number }>();
  if (!item) return json({ error: "not_found" }, 404);
  if (!isOpenStatus(item.status)) {
    return json({ error: "conflict", reason: "item_not_open" }, 409);
  }

  const round = await loadLatestRound(db, itemId);
  if (!round) return json({ error: "conflict", reason: "no_estimate_submitted" }, 409);
  if (Number(round.revision) !== parsed.revision) {
    return json({ error: "conflict", reason: "stale_revision" }, 409);
  }
  if (round.status !== "pending_owner") {
    return json({ error: "conflict", reason: "not_pending_owner" }, 409);
  }

  const nowDate = new Date();
  const now = nowDate.toISOString();
  const built = buildMaintenanceEvent({
    itemId,
    carId: Number(item.car_id),
    action: "update",
    actor: { type: "admin", userId: actorId },
    currentVersion: Number(item.version),
    changes: {
      approvalRevision: [Number(round.revision), Number(round.revision)],
      approvalStatus: ["pending_owner", "pending_admin"],
      ownerStepOverride: [null, "owner_step_overridden"],
      ownerStepOverrideReason: [null, parsed.reason],
      ownerStepOverriddenBy: [null, actorId],
    },
    now: nowDate,
  });
  if (!built.ok) return json({ error: "conflict", reason: built.reason }, 409);

  const nextVersion = built.event.stamp.version;
  const stamp = built.event.stamp.at;
  const openList = OPEN_MAINTENANCE_STATUSES.map((status) => `'${status}'`).join(", ");
  let results: unknown[];
  try {
    results = await runBatch(db, [
      db
        .prepare(
          `UPDATE maintenance_approval_rounds
              SET status = 'pending_admin', owner_decided_by = ?, owner_decided_at = ?
            WHERE id = ? AND revision = ? AND status = 'pending_owner'
              AND EXISTS (
                SELECT 1 FROM maintenance_items
                 WHERE id = ? AND version = ? AND status IN (${openList})
              )`
        )
        .bind(actorId, stamp, Number(round.id), parsed.revision, itemId, Number(item.version)),
      db
        .prepare(
          `UPDATE maintenance_items
              SET version = ?, updated_at = ?, updated_by = ?
            WHERE id = ? AND version = ? AND status IN (${openList})
              AND EXISTS (
                SELECT 1 FROM maintenance_approval_rounds
                 WHERE id = ? AND revision = ? AND status = 'pending_admin' AND owner_decided_at = ?
              )`
        )
        .bind(
          nextVersion,
          stamp,
          actorId,
          itemId,
          Number(item.version),
          Number(round.id),
          parsed.revision,
          stamp
        ),
      db
        .prepare(
          `INSERT INTO maintenance_item_events
             (item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
              action, from_status, to_status, changes, note_text, link_id)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
                    SELECT 1 FROM maintenance_items
                     WHERE id = ? AND version = ? AND updated_at = ? AND updated_by = ?
                  )
              AND EXISTS (
                    SELECT 1 FROM maintenance_approval_rounds
                     WHERE id = ? AND revision = ? AND status = 'pending_admin' AND owner_decided_at = ?
                  )
              AND NOT EXISTS (
                    SELECT 1 FROM maintenance_item_events
                     WHERE item_id = ? AND changes LIKE '%owner_step_overridden%'
                       AND changes LIKE ?
                  )`
        )
        .bind(
          built.event.itemId,
          built.event.carId,
          built.event.at,
          built.event.actorType,
          built.event.actorUserId,
          built.event.actorManagerId,
          built.event.agentName,
          built.event.tokenScope,
          built.event.action,
          built.event.fromStatus,
          built.event.toStatus,
          built.event.changesJson,
          built.event.noteText,
          built.event.linkId,
          itemId,
          nextVersion,
          stamp,
          actorId,
          Number(round.id),
          parsed.revision,
          stamp,
          itemId,
          `%"approvalRevision":[${parsed.revision},${parsed.revision}]%`
        ),
      // Abort the D1 transaction unless this stamp landed on the round, item, and event.
      db
        .prepare(
          `INSERT INTO owners (name, email, is_admin)
           SELECT NULL, NULL, NULL
            WHERE NOT EXISTS (
                    SELECT 1 FROM maintenance_items
                     WHERE id = ? AND version = ? AND updated_at = ? AND updated_by = ?
                  )
               OR NOT EXISTS (
                    SELECT 1 FROM maintenance_approval_rounds
                     WHERE id = ? AND revision = ? AND status = 'pending_admin' AND owner_decided_at = ?
                  )
               OR NOT EXISTS (
                    SELECT 1 FROM maintenance_item_events
                     WHERE item_id = ? AND at = ? AND actor_user_id = ? AND action = 'update'
                       AND changes LIKE '%owner_step_overridden%'
                  )`
        )
        .bind(
          itemId,
          nextVersion,
          stamp,
          actorId,
          Number(round.id),
          parsed.revision,
          stamp,
          itemId,
          stamp,
          actorId
        ),
    ]);
  } catch {
    return json({ error: "conflict", reason: "already_decided" }, 409);
  }

  const changed = (index: number) =>
    Number((results[index] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
  if (changed(0) !== 1 || changed(1) !== 1 || changed(2) !== 1) {
    return json({ error: "conflict", reason: "already_decided" }, 409);
  }

  // Admin email must say the owner step was overridden, not that the owner approved.
  await notifyAdminApprovalRequested(db, env, itemId, {
    ownerApproved: false,
    ownerStepOverridden: true,
    overrideReason: parsed.reason,
    revision: parsed.revision,
  });

  const savedRound = await loadLatestRound(db, itemId);
  return json({
    itemId,
    version: nextVersion,
    approvalRound: savedRound ? roundToJson(savedRound) : null,
  });
}
