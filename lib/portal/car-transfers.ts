/**
 * Car transfer and retirement (car history slice A2; Grok gate calls 2026-12-06 3:28 PM ET, Chris 3:39 PM ET).
 *
 *   GET  /api/portal/admin/cars/:id/reconcile?action=transfer-owner|transfer-manager|retire&date=YYYY-MM-01
 *        [&ownerId=N | &managerId=N|none]   dry run: blockers, warnings and the closing snapshots, no writes
 *   POST /api/portal/admin/cars/:id/transfer-owner     { date, ownerId, reason? }
 *   POST /api/portal/admin/cars/:id/transfer-manager   { date, managerId (null = no manager), reason? }
 *   POST /api/portal/admin/cars/:id/retire             { date, reason? }
 *
 * Rules:
 *   - The effective date is a month start (YYYY-MM-01) that has arrived, after the current segment's start.
 *     The books close through the month before it (closed_through_month).
 *   - The outgoing party's pooled balance through that month must be exactly $0: the owner's fleet balance
 *     (net - payouts + owner repayments) and/or the manager's ending owed balance. There is no override and no
 *     waiver; a negative owner balance clears only through an owner repayment (owner-repayments.ts).
 *   - Trips straddling the date WARN (they count where they end for owners, where they start for managers);
 *     they never block. A retirement is blocked by rows dated on or after the retire date.
 *   - Each POST is one atomic D1 batch: closing snapshot(s) (immutable, sha256 of the statement JSON), the
 *     history close/open, the manager assignment close/open, and the cars update. A 409 lists every blocker.
 * Reactivation of a retired car is v1.1.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { getCarById, type CarRow } from "./db";
import { guardConflictCode, isMissingHistoryTable, openSegment, runBatch, carHistory, type HistoryRow } from "./car-history";
import { json, readJson, validationError } from "./http";
import { currentMonthEastern } from "./ledger";
import { ownerViewDb } from "./ledger-start";
import { managerLedgerReport } from "./manager-ledger";
import {
  buildManagerAccrual,
  getManager,
  listAssignmentsForManager,
  listRates,
  rateOn,
  tripsForCars,
} from "./managers";
import { ownerCarWindow } from "./owner-car-windows";
import { saleListingClearStatements } from "./sale-listing";
import { listOwnerRepayments } from "./owner-repayments";
import { listOwnerVisibleCars } from "./owner-visible-cars";
import { carStatementTotals, fleetStatement } from "./statement-store";

export type TransferAction = "transfer-owner" | "transfer-manager" | "retire";
const ACTIONS: TransferAction[] = ["transfer-owner", "transfer-manager", "retire"];

export type Blocker = { code: string; message: string } & Record<string, unknown>;
export type Warning = { code: string; message: string } & Record<string, unknown>;

type SnapshotPlan = {
  role: "owner" | "manager";
  partyId: number;
  historyId: number;
  windowStart: string;
  windowEnd: string;
  closedThroughMonth: string;
  carNetCents: number;
  poolBalanceCents: number;
  incomeCents: number;
  expenseCents: number;
  feeCents: number;
  payoutsCents: number;
  statementJson: string;
};

type OpenAssignment = { id: number; manager_id: number; start_date: string };

export type TransferPlan = {
  action: TransferAction;
  carId: number;
  date: string;
  closedThroughMonth: string;
  blockers: Blocker[];
  warnings: Warning[];
  snapshots: SnapshotPlan[];
  segment: HistoryRow | null;
  assignment: OpenAssignment | null;
  newOwnerId: number | null;
  newManagerId: number | null;
  reason: string | null;
};

export type TransferInput = { date: unknown; ownerId?: unknown; managerId?: unknown; reason?: unknown };

function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}

function isMonthStart(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  return year >= 2000 && year <= 2100;
}

function positiveId(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function openAssignment(db: PortalD1, carId: number): Promise<OpenAssignment | null> {
  return db
    .prepare(`SELECT id, manager_id, start_date FROM car_manager_assignments WHERE car_id = ? AND end_date IS NULL`)
    .bind(carId)
    .first<OpenAssignment>();
}

/** The owner's pooled balance through `month` (net - payouts + repayments), read through the owner view. */
export async function ownerPooledBalance(db: PortalD1, ownerId: number, month: string) {
  const ownerDb = ownerViewDb(db, ownerId);
  const cars = await listOwnerVisibleCars(db, ownerId);
  const [fleet, repayments] = await Promise.all([
    fleetStatement(ownerDb, cars, month, currentMonthEastern(), ownerId),
    listOwnerRepayments(db, ownerId),
  ]);
  // A repayment settles the closed-period shortfall whenever it is received (it is usually received after
  // the month closes), so repayments received after the month count here too.
  const laterRepaidCents = (repayments ?? [])
    .filter((row) => row.received_date.slice(0, 7) > month)
    .reduce((sum, row) => sum + Number(row.amount_cents), 0);
  const repaymentsThroughCents = (fleet.repayments?.throughMonthCents ?? 0) + laterRepaidCents;
  return {
    balanceCents: fleet.balanceCents + laterRepaidCents,
    netToDateCents: fleet.totals.netToDateCents,
    payoutsThroughCents: fleet.payouts.throughMonthCents,
    repaymentsThroughCents,
  };
}

async function managerPooledBalance(db: PortalD1, managerId: number, month: string) {
  const manager = await getManager(db, managerId);
  if (!manager) return null;
  const [rates, assignments] = await Promise.all([listRates(db, managerId), listAssignmentsForManager(db, managerId)]);
  const report = await managerLedgerReport(db, manager, rates, assignments, month);
  return { endingOwedCents: report.balance.endingOwedCents, rates };
}

async function ownerSnapshot(
  db: PortalD1,
  car: CarRow,
  segment: HistoryRow,
  date: string,
  closedThroughMonth: string,
  balance: Awaited<ReturnType<typeof ownerPooledBalance>>
): Promise<SnapshotPlan | Blocker> {
  const ownerId = Number(segment.owner_id);
  const window = await ownerCarWindow(db, ownerId, Number(car.id));
  if (!window || window.end !== null || window.start >= date) {
    return { code: "date_not_after_owner_window", message: "The date must be after the current owner's window start." };
  }
  const totals = await carStatementTotals(ownerViewDb(db, ownerId), car, closedThroughMonth, currentMonthEastern());
  const statement = {
    kind: "owner_closing",
    carId: Number(car.id),
    ownerId,
    windowStart: window.start,
    windowEnd: date,
    closedThroughMonth,
    months: totals.months,
    totals: { incomeCents: totals.incomeCents, expenseCents: totals.expenseCents, feeCents: totals.feeCents, netCents: totals.netCents },
    pool: balance,
  };
  return {
    role: "owner",
    partyId: ownerId,
    historyId: Number(segment.id),
    windowStart: window.start,
    windowEnd: date,
    closedThroughMonth,
    carNetCents: totals.netCents,
    poolBalanceCents: balance.balanceCents,
    incomeCents: totals.incomeCents,
    expenseCents: totals.expenseCents,
    feeCents: totals.feeCents,
    payoutsCents: balance.payoutsThroughCents,
    statementJson: JSON.stringify(statement),
  };
}

async function managerSnapshot(
  db: PortalD1,
  carId: number,
  segment: HistoryRow,
  assignment: OpenAssignment,
  date: string,
  closedThroughMonth: string,
  pool: { endingOwedCents: number; rates: Awaited<ReturnType<typeof listRates>> }
): Promise<SnapshotPlan | Blocker> {
  if (assignment.start_date >= date) {
    return { code: "date_not_after_manager_window", message: "The date must be after the current manager's start date." };
  }
  const window = { id: Number(assignment.id), car_id: carId, start_date: assignment.start_date, end_date: date };
  const accrual = buildManagerAccrual({ rates: pool.rates, assignments: [window], tripsByCar: await tripsForCars(db, [carId]) });
  const trips = accrual.trips.filter((t) => t.startDate < date && t.startDate.slice(0, 7) <= closedThroughMonth);
  const shareCents = trips.reduce((sum, t) => sum + t.shareCents, 0);
  const statement = {
    kind: "manager_closing",
    carId,
    managerId: Number(assignment.manager_id),
    windowStart: assignment.start_date,
    windowEnd: date,
    closedThroughMonth,
    trips: trips.map((t) => ({ tripId: t.tripId, startDate: t.startDate, incomeCents: t.incomeCents, feeCents: t.feeCents, shareCents: t.shareCents })),
    shareCents,
    pool: { endingOwedCents: pool.endingOwedCents },
  };
  return {
    role: "manager",
    partyId: Number(assignment.manager_id),
    historyId: Number(segment.id),
    windowStart: assignment.start_date,
    windowEnd: date,
    closedThroughMonth,
    carNetCents: shareCents,
    poolBalanceCents: pool.endingOwedCents,
    incomeCents: trips.reduce((sum, t) => sum + t.incomeCents, 0),
    expenseCents: 0,
    feeCents: trips.reduce((sum, t) => sum + t.feeCents, 0),
    payoutsCents: 0,
    statementJson: JSON.stringify(statement),
  };
}

function isBlocker(value: SnapshotPlan | Blocker): value is Blocker {
  return "code" in value;
}

/**
 * Plan an action: every blocker and warning, and the closing snapshots. Never writes. A null result means
 * migration 0022 is not applied (the caller answers 409 migration_pending).
 */
export async function planTransfer(
  db: PortalD1,
  car: CarRow,
  action: TransferAction,
  input: TransferInput
): Promise<{ ok: true; plan: TransferPlan } | { ok: false; fields: Record<string, string> } | null> {
  const carId = Number(car.id);
  const fields: Record<string, string> = {};
  if (!isMonthStart(input.date)) fields.date = "Transfers and retirements take effect on a month start (YYYY-MM-01).";
  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== "string" || input.reason.trim().length > 200) fields.reason = "Keep the reason to 200 characters.";
    else reason = input.reason.trim() || null;
  }
  let newOwnerId: number | null = null;
  let newManagerId: number | null = null;
  if (action === "transfer-owner") {
    newOwnerId = positiveId(input.ownerId);
    if (newOwnerId === null) fields.ownerId = "Choose the new owner.";
    else if (!(await db.prepare(`SELECT id FROM owners WHERE id = ?`).bind(newOwnerId).first())) fields.ownerId = "Unknown owner.";
  }
  if (action === "transfer-manager") {
    if (input.managerId === null || input.managerId === "none") newManagerId = null;
    else {
      newManagerId = positiveId(input.managerId);
      if (newManagerId === null) fields.managerId = "Choose the new manager, or null for no manager.";
      else if (!(await getManager(db, newManagerId))) fields.managerId = "Unknown manager.";
    }
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  const date = input.date as string;
  const closedThroughMonth = previousMonth(date.slice(0, 7));

  let segment: HistoryRow | "missing_table" | null;
  try {
    segment = await openSegment(db, carId);
  } catch (error) {
    if (isMissingHistoryTable(error)) return null;
    throw error;
  }
  if (segment === "missing_table") return null;

  const blockers: Blocker[] = [];
  const warnings: Warning[] = [];
  const snapshots: SnapshotPlan[] = [];
  const assignment = await openAssignment(db, carId);

  const status = await db.prepare(`SELECT status FROM cars WHERE id = ?`).bind(carId).first<{ status: string | null }>();
  if (status?.status === "retired" || segment === null) {
    blockers.push({ code: "car_retired", message: "This car is retired. Reactivation is not available yet (v1.1)." });
  }
  const currentMonthStart = `${currentMonthEastern()}-01`;
  if (date > currentMonthStart) {
    blockers.push({ code: "date_in_future", message: "The month must have started. Use this month's start or an earlier one.", latest: currentMonthStart });
  }
  if (segment && date <= segment.start_date) {
    blockers.push({ code: "date_not_after_current_segment", message: "The date must be after the current segment starts.", segmentStart: segment.start_date });
  }
  if (action === "transfer-owner" && segment && newOwnerId === Number(segment.owner_id)) {
    blockers.push({ code: "same_owner", message: "The car already belongs to this owner." });
  }
  const currentManagerId = assignment ? Number(assignment.manager_id) : null;
  if (action === "transfer-manager" && newManagerId === currentManagerId) {
    blockers.push({ code: "same_manager", message: newManagerId === null ? "The car has no manager." : "The car already has this manager." });
  }
  if (action === "transfer-manager" && newManagerId !== null) {
    const rates = await listRates(db, newManagerId);
    if (rateOn(rates, date) === null) {
      blockers.push({ code: "manager_has_no_rate", message: "The new manager has no share rate in effect on that date." });
    }
  }
  if (action === "retire") {
    const after = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM trips WHERE car_id = ? AND COALESCE(end_date, start_date) >= ?) AS trips,
                (SELECT COUNT(*) FROM expenses WHERE car_id = ? AND entry_date >= ?) AS expenses,
                (SELECT COUNT(*) FROM car_ledger WHERE car_id = ? AND entry_date >= ?) AS ledger`
      )
      .bind(carId, date, carId, date, carId, date)
      .first<{ trips: number; expenses: number; ledger: number }>();
    const counts = { trips: Number(after?.trips ?? 0), expenses: Number(after?.expenses ?? 0), ledger: Number(after?.ledger ?? 0) };
    if (counts.trips + counts.expenses + counts.ledger > 0) {
      blockers.push({ code: "rows_after_retire_date", message: "Trips, expenses or ledger rows are dated on or after the retire date.", ...counts });
    }
  }

  // Straddling trips warn, never block.
  const straddling = await db
    .prepare(
      `SELECT id, external_trip_id, start_date, end_date, status FROM trips
        WHERE car_id = ? AND start_date < ? AND (end_date IS NULL OR end_date >= ?) ORDER BY start_date, id`
    )
    .bind(carId, date, date)
    .all<{ id: number; external_trip_id: string; start_date: string; end_date: string | null; status: string }>();
  if (straddling.results.length > 0) {
    warnings.push({
      code: "trips_straddle_date",
      message:
        action === "transfer-manager"
          ? "These trips start before the date: the manager share stays with the outgoing manager (share follows the start date)."
          : "These trips end on or after the date: they count for the incoming owner (a trip counts in the month it ends).",
      trips: straddling.results.map((t) => ({ id: Number(t.id), externalTripId: t.external_trip_id, startDate: t.start_date, endDate: t.end_date, status: t.status })),
    });
  }

  if (segment && blockers.every((b) => b.code !== "date_in_future" && b.code !== "date_not_after_current_segment")) {
    if (action === "transfer-owner" || action === "retire") {
      const balance = await ownerPooledBalance(db, Number(segment.owner_id), closedThroughMonth);
      if (balance.balanceCents !== 0) {
        blockers.push({
          code: "owner_balance_not_zero",
          message:
            balance.balanceCents > 0
              ? "Panamerica still owes the owner: record the payout first."
              : "The owner owes a shortfall: it clears only when the owner repays it (record an owner repayment).",
          balanceCents: balance.balanceCents,
          throughMonth: closedThroughMonth,
        });
      }
      const snap = await ownerSnapshot(db, car, segment, date, closedThroughMonth, balance);
      if (isBlocker(snap)) blockers.push(snap);
      else snapshots.push(snap);
    }
    if (assignment && (action === "transfer-manager" || action === "retire")) {
      const pool = await managerPooledBalance(db, Number(assignment.manager_id), closedThroughMonth);
      if (pool) {
        if (pool.endingOwedCents !== 0) {
          blockers.push({
            code: "manager_balance_not_zero",
            message: "The outgoing manager's balance is not $0: settle the manager payout first.",
            endingOwedCents: pool.endingOwedCents,
            throughMonth: closedThroughMonth,
          });
        }
        const snap = await managerSnapshot(db, carId, segment, assignment, date, closedThroughMonth, pool);
        if (isBlocker(snap)) blockers.push(snap);
        else snapshots.push(snap);
      }
    }
  }

  return {
    ok: true,
    plan: {
      action,
      carId,
      date,
      closedThroughMonth,
      blockers,
      warnings,
      snapshots,
      segment: segment ?? null,
      assignment,
      newOwnerId,
      newManagerId,
      reason,
    },
  };
}

async function snapshotStatement(db: PortalD1, carId: number, snap: SnapshotPlan, reason: string | null, actorId: number): Promise<D1Prepared> {
  return db
    .prepare(
      `INSERT INTO car_closing_snapshots (car_id, history_id, role, party_id, window_start, window_end, closed_through_month,
         car_net_cents, pool_balance_cents, income_cents, expense_cents, fee_cents, payouts_cents, statement_json,
         content_sha256, reason, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      carId,
      snap.historyId,
      snap.role,
      snap.partyId,
      snap.windowStart,
      snap.windowEnd,
      snap.closedThroughMonth,
      snap.carNetCents,
      snap.poolBalanceCents,
      snap.incomeCents,
      snap.expenseCents,
      snap.feeCents,
      snap.payoutsCents,
      snap.statementJson,
      await sha256Hex(snap.statementJson),
      reason,
      actorId
    );
}

function closeSegment(db: PortalD1, segment: HistoryRow, date: string, kind: "owner_transfer" | "manager_transfer" | "retire", reason: string | null, actorId: number): D1Prepared {
  return db
    .prepare(
      `UPDATE car_assignment_history
          SET end_date = ?, end_kind = ?, end_reason = ?, closed_by = ?, closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ? AND end_date IS NULL`
    )
    .bind(date, kind, reason, actorId, segment.id);
}

function openNextSegment(db: PortalD1, segment: HistoryRow, ownerId: number, managerId: number | null, date: string, kind: "owner_transfer" | "manager_transfer", reason: string | null, actorId: number): D1Prepared {
  return db
    .prepare(
      `INSERT INTO car_assignment_history (car_id, owner_id, manager_id, start_date, start_kind, reason, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(segment.car_id, ownerId, managerId, date, kind, reason, actorId);
}

function closeAssignmentStatement(db: PortalD1, assignment: OpenAssignment, date: string, reason: string | null, actorId: number): D1Prepared {
  return db
    .prepare(`UPDATE car_manager_assignments SET end_date = ?, reason = ?, closed_by = ? WHERE id = ? AND end_date IS NULL`)
    .bind(date, reason, actorId, assignment.id);
}

/** True once migration 0013 (cars.purchase_price_cents) is applied, so the batch never names a missing column. */
async function hasPurchasePriceColumn(db: PortalD1): Promise<boolean> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('cars') WHERE name = 'purchase_price_cents'`)
    .first<{ n: number }>();
  return Number(row?.n ?? 0) > 0;
}

/**
 * The atomic batch for an unblocked plan. Snapshots go in before the closes so the freeze applies at once.
 * An owner change or a retirement also clears the car's purchase price in the same batch: the price is the
 * outgoing owner's own figure, so the new owner must not inherit it or the ROI built from it. A manager
 * change leaves it alone (same owner).
 */
export async function transferStatements(db: PortalD1, plan: TransferPlan, actorId: number): Promise<D1Prepared[]> {
  const segment = plan.segment!;
  const reason = plan.reason;
  const out: D1Prepared[] = [];
  if (plan.action !== "transfer-manager") {
    // Legacy payouts with no owner_id stay with the outgoing owner (before the freeze lands).
    out.push(db.prepare(`UPDATE payouts SET owner_id = ? WHERE car_id = ? AND owner_id IS NULL`).bind(segment.owner_id, plan.carId));
    // The seller's Marketplace ad ends with their ownership (or the car's retirement): event row, then delete.
    out.push(...(await saleListingClearStatements(db, plan.carId, plan.action, actorId)));
  }
  for (const snap of plan.snapshots) out.push(await snapshotStatement(db, plan.carId, snap, reason, actorId));
  if (plan.action === "transfer-owner") {
    out.push(closeSegment(db, segment, plan.date, "owner_transfer", reason, actorId));
    out.push(openNextSegment(db, segment, plan.newOwnerId!, segment.manager_id === null ? null : Number(segment.manager_id), plan.date, "owner_transfer", reason, actorId));
    out.push(
      db
        .prepare(`UPDATE cars SET owner_id = ?, owner_since = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
        .bind(plan.newOwnerId, plan.date, plan.carId)
    );
  } else if (plan.action === "transfer-manager") {
    out.push(closeSegment(db, segment, plan.date, "manager_transfer", reason, actorId));
    out.push(openNextSegment(db, segment, Number(segment.owner_id), plan.newManagerId, plan.date, "manager_transfer", reason, actorId));
    if (plan.assignment) out.push(closeAssignmentStatement(db, plan.assignment, plan.date, reason, actorId));
    if (plan.newManagerId !== null) {
      out.push(
        db
          .prepare(`INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, ?, ?)`)
          .bind(plan.carId, plan.newManagerId, plan.date, actorId)
      );
    }
  } else {
    out.push(closeSegment(db, segment, plan.date, "retire", reason, actorId));
    if (plan.assignment) out.push(closeAssignmentStatement(db, plan.assignment, plan.date, reason, actorId));
    out.push(
      db
        .prepare(
          `UPDATE cars SET status = 'retired', retired_at = ?, retired_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`
        )
        .bind(plan.date, reason, plan.carId)
    );
  }
  if (plan.action !== "transfer-manager" && (await hasPurchasePriceColumn(db))) {
    out.push(
      db
        .prepare(`UPDATE cars SET purchase_price_cents = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
        .bind(plan.carId)
    );
  }
  return out;
}

function planJson(plan: TransferPlan) {
  return {
    ok: plan.blockers.length === 0,
    action: plan.action,
    carId: plan.carId,
    date: plan.date,
    closedThroughMonth: plan.closedThroughMonth,
    blockers: plan.blockers,
    warnings: plan.warnings,
    snapshots: plan.snapshots.map((snapshot) => {
      const rest: Partial<typeof snapshot> = { ...snapshot };
      delete rest.statementJson;
      delete rest.historyId;
      return rest;
    }),
  };
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/** Admin routes (the caller, routeAdmin, has already required an admin session). */
export async function routeCarTransfers(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  const match = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/(reconcile|transfer-owner|transfer-manager|retire)$/);
  if (!match) return null;
  const carId = parsePathId(match[1]);
  if (carId === null) return json({ error: "not_found" }, 404);
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "not_found" }, 404);

  let action: TransferAction;
  let input: TransferInput;
  if (match[2] === "reconcile") {
    if (method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const params = new URL(request.url).searchParams;
    const raw = params.get("action") ?? "";
    if (!ACTIONS.includes(raw as TransferAction)) {
      return validationError({ action: "Use transfer-owner, transfer-manager or retire." });
    }
    action = raw as TransferAction;
    const managerParam = params.get("managerId");
    input = {
      date: params.get("date"),
      ownerId: params.get("ownerId") ?? undefined,
      managerId: managerParam === null ? undefined : managerParam === "none" ? null : managerParam,
    };
    if (action === "transfer-manager" && managerParam === null) {
      return validationError({ managerId: "Choose the new manager, or managerId=none for no manager." });
    }
  } else {
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    action = match[2] as TransferAction;
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const value = body.value && typeof body.value === "object" && !Array.isArray(body.value) ? (body.value as Record<string, unknown>) : {};
    if (action === "transfer-manager" && !("managerId" in value)) {
      return validationError({ managerId: "Choose the new manager, or null for no manager." });
    }
    input = { date: value.date, ownerId: value.ownerId, managerId: value.managerId, reason: value.reason };
  }

  const planned = await planTransfer(db, car, action, input);
  if (planned === null) return json({ error: "conflict", reason: "migration_pending" }, 409);
  if (!planned.ok) return validationError(planned.fields);
  const plan = planned.plan;
  if (match[2] === "reconcile") return json(planJson(plan));
  if (plan.blockers.length > 0) {
    return json({ error: "conflict", reason: "blocked", ...planJson(plan) }, 409);
  }
  try {
    await runBatch(db, await transferStatements(db, plan, actorId));
  } catch (error) {
    const code = guardConflictCode(error);
    if (code) return json({ error: "conflict", reason: code }, 409);
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed/i.test(message)) return json({ error: "conflict", reason: "concurrent_change" }, 409);
    if (/CHECK constraint failed/i.test(message)) return json({ error: "conflict", reason: "balance_changed" }, 409);
    throw error;
  }
  const history = await carHistory(db, carId);
  return json({ ...planJson(plan), done: true, history });
}
