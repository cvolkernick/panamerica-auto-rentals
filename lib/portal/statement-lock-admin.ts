/**
 * Admin action: lock a closed month for a manager or a car at the amount actually paid (FE-76).
 *
 * POST /api/portal/admin/statement-locks
 *   { "kind": "manager" | "car", "subjectId": 1, "month": "2026-11", "lockedCents": 12345, "note": "...", "apply": true }
 *
 * Default is a dry run: it shows what the month computes to now (the payment-based method included), any
 * existing lock, the difference, and where the "adjustment for <month>" line would go. Nothing is written
 * unless apply is exactly true and lockedCents is given. The amount is always typed in by the admin; this
 * code never guesses what was paid. Writing the same lock again is a no-op; a different amount for an
 * already locked month is refused (409) so a paid month is never silently re-locked.
 */
import type { PortalD1 } from "./d1";
import { getCarById } from "./db";
import { loadLedgerRows } from "./manager-ledger";
import { getManager, listAssignmentsForManager, listRates, managerAccrual } from "./managers";
import { monthName } from "./payout-statements";
import { nextMonth } from "./statement";
import { carUnlockedMonthNets } from "./statement-store";
import { insertLock, isMissingLocksTable, listLockRows, type LockKind } from "./statement-locks";

export type LockRequest = {
  kind: LockKind;
  subjectId: number;
  month: string;
  lockedCents: number | null;
  note: string | null;
  apply: boolean;
};

export function parseLockRequest(
  body: unknown,
  currentMonth: string
): { ok: true; value: LockRequest } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, fields: { body: "Send JSON with kind, subjectId and month." } };
  }
  const b = body as Record<string, unknown>;
  const kind = b.kind === "manager" || b.kind === "car" ? b.kind : null;
  if (!kind) fields.kind = "Use \"manager\" or \"car\".";
  const subjectId = typeof b.subjectId === "number" && Number.isSafeInteger(b.subjectId) && b.subjectId > 0 ? b.subjectId : null;
  if (subjectId === null) fields.subjectId = "Use the manager or car id.";
  const month = typeof b.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(b.month) ? b.month : null;
  if (!month) fields.month = "Use YYYY-MM.";
  else if (month >= currentMonth) fields.month = "Only a month that has ended can be locked.";
  let lockedCents: number | null = null;
  if (b.lockedCents !== undefined && b.lockedCents !== null) {
    if (typeof b.lockedCents === "number" && Number.isSafeInteger(b.lockedCents)) lockedCents = b.lockedCents;
    else fields.lockedCents = "Use whole cents, for example 12345 for $123.45.";
  }
  let note: string | null = null;
  if (b.note !== undefined && b.note !== null) {
    if (typeof b.note === "string" && b.note.trim().length <= 200) note = b.note.trim() || null;
    else fields.note = "Up to 200 characters.";
  }
  const apply = b.apply === true;
  if (apply && lockedCents === null && !fields.lockedCents) fields.lockedCents = "Enter the amount that was paid to apply a lock.";
  if (Object.keys(fields).length > 0 || !kind || subjectId === null || !month) return { ok: false, fields };
  return { ok: true, value: { kind, subjectId, month, lockedCents, note, apply } };
}

export type LockOutcome =
  | { status: 404; body: { error: "not_found" } }
  | { status: 409; body: Record<string, unknown> }
  | { status: 200; body: Record<string, unknown> };

export async function planOrApplyLock(
  db: PortalD1,
  input: LockRequest,
  actorId: number,
  currentMonth: string
): Promise<LockOutcome> {
  let computedCents = 0;
  let payoutsRecorded: { date: string; amountCents: number; note: string | null }[] | undefined;
  if (input.kind === "manager") {
    const manager = await getManager(db, input.subjectId);
    if (!manager) return { status: 404, body: { error: "not_found" } };
    const [rates, assignments] = await Promise.all([
      listRates(db, input.subjectId),
      listAssignmentsForManager(db, input.subjectId),
    ]);
    // Unlocked figure: no managerId, so no lock is applied.
    const accrual = await managerAccrual(db, rates, assignments);
    computedCents = accrual.months.find((row) => row.month === input.month)?.shareCents ?? 0;
    const tables = await loadLedgerRows(db, input.subjectId);
    const after = nextMonth(nextMonth(input.month));
    // A hint only: payouts dated in the month or the month after (when that month's share is usually paid).
    payoutsRecorded = tables.payouts
      .filter((row) => row.date >= input.month + "-01" && row.date < after + "-01")
      .map((row) => ({ date: row.date, amountCents: Number(row.amount_cents), note: row.note }));
  } else {
    const car = await getCarById(db, input.subjectId);
    if (!car) return { status: 404, body: { error: "not_found" } };
    const nets = await carUnlockedMonthNets(db, car, currentMonth);
    computedCents = nets.find((row) => row.month === input.month)?.cents ?? 0;
  }
  const existingRows = await listLockRows(db, input.kind, input.subjectId);
  const existing = existingRows.find((row) => row.month === input.month) ?? null;
  const lockedCents = input.lockedCents ?? (existing ? Number(existing.locked_cents) : null);
  const differenceCents = lockedCents === null ? null : computedCents - lockedCents;
  const summary = {
    kind: input.kind,
    subjectId: input.subjectId,
    month: input.month,
    computedCents,
    lockedCents,
    differenceCents,
    adjustmentMonth: nextMonth(input.month),
    adjustmentLabel: "Adjustment for " + monthName(input.month),
    existing: existing
      ? { lockedCents: Number(existing.locked_cents), note: existing.note, createdAt: existing.created_at }
      : null,
    ...(payoutsRecorded ? { payoutsRecorded } : {}),
  };
  if (!input.apply) return { status: 200, body: { dryRun: true, applied: false, ...summary } };
  if (existing) {
    if (Number(existing.locked_cents) === input.lockedCents) {
      return { status: 200, body: { dryRun: false, applied: false, unchanged: true, ...summary } };
    }
    return { status: 409, body: { error: "already_locked", ...summary } };
  }
  try {
    await insertLock(
      db,
      { kind: input.kind, subjectId: input.subjectId, month: input.month, lockedCents: input.lockedCents as number, note: input.note },
      actorId
    );
  } catch (error) {
    if (isMissingLocksTable(error)) return { status: 409, body: { error: "migration_pending", ...summary } };
    throw error;
  }
  return { status: 200, body: { dryRun: false, applied: true, ...summary, existing: null } };
}
