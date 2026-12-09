/**
 * Re-apply parked Wheelbase review items (types the importer did not know when the file was imported).
 *
 * Why a delta: import_review_items keeps each parked row's raw Credit, Debit, CC Fee, Wheelbase Fee and
 * Deposit Date, but the trip row only stores totals, and the original CSV is not kept. So the payout of an
 * already-imported trip cannot be rebuilt from scratch. Instead the parked rows are mapped with the same
 * rules the importer now uses, and the result is added to the stored totals as one delta.
 *
 * Why that is safe:
 *   - A parked row was never in the trip's totals (the importer left it out), so adding it counts it once.
 *   - Every applied row is stamped resolved in the same D1 batch as the trip update, and only unresolved rows
 *     are considered, so running it twice does nothing the second time.
 *   - The trip update only runs if the trip is still exactly as read (same import, same payout) and the rows
 *     are still unresolved. If anything changed in between, nothing is written for that trip.
 *   - It applies only when the trip was last written by the same committed import that parked the rows. A trip
 *     that a later import rewrote already has its totals rebuilt from that file, so older parked rows are stale.
 *   - Trips in a closed period, or on a retired car, are skipped (and the D1 freeze triggers would abort anyway).
 *   - No schema change: the resolved stamp lives inside the item's detail JSON (resolved_at).
 *
 * Default is a dry run. Nothing is written unless apply is true.
 */
import type { PortalD1 } from "./d1";
import { closedPeriodLines } from "./import-closed-periods";
import { classifyDeposit } from "./import/dates";
import { parseMoneyOrZero, parseMoneyToCents } from "./import/money";
import {
  isClawbackType,
  isKnownWheelbaseType,
  pairWheelbaseRefunds,
  wheelbaseCountsAsIncome,
  type RefundTxn,
} from "./import/wheelbase";

export const REAPPLY_RESOLVED_KEY = "resolved_at";

export type ParkedItemInput = {
  id: number;
  kind: string;
  typeRaw: string | null;
  detail: Record<string, string>;
};

export type ParkedMovement = {
  payoutCents: number;
  feesCents: number;
  pendingPayoutCents: number;
  hasPending: boolean;
};

export type ParkedPlan = {
  movement: ParkedMovement;
  /** Items that are now mapped. "payout" moved money; "renter_side_only" moved none. */
  resolved: { id: number; as: "payout" | "renter_side_only" }[];
  /** Candidate items that still do not pair or parse. They stay parked. */
  leftoverIds: number[];
};

function isCandidate(item: ParkedItemInput): boolean {
  const type = item.typeRaw ?? "";
  if (item.kind === "unknown_type") return isKnownWheelbaseType(type) || isClawbackType(type);
  if (item.kind === "unparsed") return type === "Refund" && item.detail.reason === "refund_without_reversal";
  return false;
}

/** Pure: map the parked rows of ONE booking with the importer's current rules. */
export function planParkedWheelbase(items: readonly ParkedItemInput[]): ParkedPlan {
  const movement: ParkedMovement = { payoutCents: 0, feesCents: 0, pendingPayoutCents: 0, hasPending: false };
  const resolved: ParkedPlan["resolved"] = [];
  const leftover = new Set<number>();
  const refundRows: RefundTxn[] = [];

  for (const item of items) {
    if (!isCandidate(item)) continue;
    const d = item.detail;
    const deposit = classifyDeposit(d["Deposit Date"] ?? "");
    const credit = parseMoneyOrZero(d.Credit ?? "");
    const debit = parseMoneyOrZero(d.Debit ?? "");
    const ccFee = parseMoneyOrZero(d["CC Fee"] ?? "");
    const wheelbaseFee = parseMoneyOrZero(d["Wheelbase Fee"] ?? "");
    const type = item.typeRaw ?? "";
    const isRefundShaped = type === "Refund" || isClawbackType(type);
    const amount = isRefundShaped ? parseMoneyToCents(d.Amount ?? "") : 0;
    if (
      deposit === "bad" ||
      credit === null ||
      debit === null ||
      ccFee === null ||
      wheelbaseFee === null ||
      amount === null
    ) {
      leftover.add(item.id);
      continue;
    }
    if (isRefundShaped) {
      refundRows.push({
        rowNumber: item.id,
        key: item.id,
        type: type === "Refund" ? "Refund" : "Reversal",
        typeRaw: type,
        amountAbs: Math.abs(amount),
        credit,
        debit,
        ccFee,
        wheelbaseFee,
        pending: deposit === "pending",
        detail: d,
      });
      continue;
    }
    movement.payoutCents += credit - debit;
    movement.feesCents += ccFee + wheelbaseFee;
    if (deposit === "pending") {
      movement.hasPending = true;
      movement.pendingPayoutCents += credit - debit;
    }
    resolved.push({ id: item.id, as: "payout" });
  }

  const paired = pairWheelbaseRefunds(refundRows);
  paired.applied.forEach((txn, index) => {
    movement.payoutCents += txn.credit - txn.debit;
    movement.feesCents += txn.ccFee + txn.wheelbaseFee;
    if (txn.pending) {
      movement.hasPending = true;
      movement.pendingPayoutCents += txn.credit - txn.debit;
    }
    const rows = paired.appliedRows[index];
    resolved.push({ id: rows.refund.key!, as: "payout" }, { id: rows.reversal.key!, as: "payout" });
  });
  for (const row of paired.renterOnly) resolved.push({ id: row.key!, as: "renter_side_only" });
  for (const { row } of paired.review) leftover.add(row.key!);

  resolved.sort((a, b) => a.id - b.id);
  return { movement, resolved, leftoverIds: [...leftover].sort((a, b) => a - b) };
}

export type ReapplyOutcome = {
  externalTripId: string;
  importId: number;
  tripId: number | null;
  itemIds: number[];
  status: "applied" | "would_apply" | "skipped" | "error";
  reason?: string;
  leftoverItemIds?: number[];
  before?: { payoutCents: number; platformFeesCents: number; countsAsIncome: boolean };
  after?: { payoutCents: number; platformFeesCents: number; countsAsIncome: boolean };
};

type ParkedRow = {
  id: number;
  import_id: number;
  kind: string;
  external_trip_id: string | null;
  type_raw: string | null;
  detail: string;
  platform: string;
  import_status: string;
};

type TripRow = {
  id: number;
  car_id: number;
  external_trip_id: string;
  start_date: string;
  end_date: string | null;
  status: string;
  counts_as_income: number;
  platform_fees_cents: number | null;
  payout_cents: number;
  pending_payout_cents: number | null;
  has_pending: number;
  import_id: number | null;
};

function parseDetail(text: string): Record<string, string> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") out[key] = value;
    return out;
  } catch {
    return null;
  }
}

export async function reapplyParkedWheelbase(
  db: PortalD1,
  options: { apply: boolean; now?: Date }
): Promise<{ outcomes: ReapplyOutcome[] }> {
  if (options.apply && typeof db.batch !== "function") throw new Error("d1_batch_required");
  const rows = await db
    .prepare(
      `SELECT r.id, r.import_id, r.kind, r.external_trip_id, r.type_raw, r.detail,
              i.platform, i.status AS import_status
       FROM import_review_items r JOIN trip_imports i ON i.id = r.import_id
       WHERE r.external_trip_id IS NOT NULL
         AND r.kind IN ('unknown_type', 'unparsed')
         AND r.type_raw IN ('Remainder Charge', 'Withdrawal', 'Refund')
         AND r.detail NOT LIKE '%"${REAPPLY_RESOLVED_KEY}"%'
       ORDER BY r.id`
    )
    .bind()
    .all<ParkedRow>();

  const groups = new Map<string, { importId: number; externalTripId: string; importStatus: string; platform: string; rows: ParkedRow[] }>();
  for (const row of rows.results) {
    const key = `${row.import_id}|${row.external_trip_id}`;
    const group = groups.get(key) ?? {
      importId: Number(row.import_id),
      externalTripId: row.external_trip_id as string,
      importStatus: row.import_status,
      platform: row.platform,
      rows: [],
    };
    group.rows.push(row);
    groups.set(key, group);
  }

  const outcomes: ReapplyOutcome[] = [];
  for (const group of groups.values()) {
    const base = {
      externalTripId: group.externalTripId,
      importId: group.importId,
      itemIds: group.rows.map((row) => Number(row.id)),
    };
    const skip = (reason: string, tripId: number | null = null): void => {
      outcomes.push({ ...base, tripId, status: "skipped", reason });
    };
    if (group.platform.toLowerCase() !== "wheelbase") continue;
    if (group.importStatus !== "committed") {
      skip("import_not_committed");
      continue;
    }
    const trip = await db
      .prepare(
        `SELECT id, car_id, external_trip_id, start_date, end_date, status, counts_as_income,
                platform_fees_cents, payout_cents, pending_payout_cents, has_pending, import_id
         FROM trips WHERE platform = 'wheelbase' AND external_trip_id = ?`
      )
      .bind(group.externalTripId)
      .first<TripRow>();
    if (!trip) {
      skip("trip_not_found");
      continue;
    }
    const tripId = Number(trip.id);
    if (trip.import_id === null || Number(trip.import_id) !== group.importId) {
      skip("trip_rewritten_by_later_import", tripId);
      continue;
    }
    const items: ParkedItemInput[] = [];
    for (const row of group.rows) {
      const detail = parseDetail(row.detail);
      if (detail) items.push({ id: Number(row.id), kind: row.kind, typeRaw: row.type_raw, detail });
    }
    const plan = planParkedWheelbase(items);
    if (plan.resolved.length === 0) {
      outcomes.push({ ...base, tripId, status: "skipped", reason: "nothing_mappable", leftoverItemIds: plan.leftoverIds });
      continue;
    }
    const lines = [
      {
        id: tripId,
        row_number: 0,
        external_trip_id: trip.external_trip_id,
        start_date: trip.start_date,
        end_date: trip.end_date,
        car_id: Number(trip.car_id),
      },
    ];
    const frozen = await closedPeriodLines(db, "wheelbase", lines);
    if (frozen.length > 0) {
      skip(frozen[0].reason, tripId);
      continue;
    }

    const payoutBefore = Number(trip.payout_cents);
    const feesBefore = trip.platform_fees_cents === null ? 0 : Number(trip.platform_fees_cents);
    const payoutAfter = payoutBefore + plan.movement.payoutCents;
    const feesAfter = feesBefore + plan.movement.feesCents;
    const countsBefore = Number(trip.counts_as_income) === 1;
    const countsAfter = wheelbaseCountsAsIncome(trip.status, payoutAfter);
    const before = { payoutCents: payoutBefore, platformFeesCents: feesBefore, countsAsIncome: countsBefore };
    const after = { payoutCents: payoutAfter, platformFeesCents: feesAfter, countsAsIncome: countsAfter };
    const common = { ...base, tripId, before, after, leftoverItemIds: plan.leftoverIds };

    if (!options.apply) {
      outcomes.push({ ...common, status: "would_apply" });
      continue;
    }

    const stamp = (options.now ?? new Date()).toISOString();
    const resolvedIds = plan.resolved.map((entry) => entry.id);
    const marks = resolvedIds.map(() => "?").join(", ");
    const statements = [
      db
        .prepare(
          `UPDATE trips
           SET payout_cents = payout_cents + ?,
               platform_fees_cents = COALESCE(platform_fees_cents, 0) + ?,
               pending_payout_cents = COALESCE(pending_payout_cents, 0) + ?,
               has_pending = max(has_pending, ?),
               counts_as_income = ?,
               updated_at = ?
           WHERE id = ? AND import_id = ? AND payout_cents = ?
             AND (SELECT COUNT(*) FROM import_review_items
                   WHERE id IN (${marks}) AND detail NOT LIKE '%"${REAPPLY_RESOLVED_KEY}"%') = ?`
        )
        .bind(
          plan.movement.payoutCents,
          plan.movement.feesCents,
          plan.movement.pendingPayoutCents,
          plan.movement.hasPending ? 1 : 0,
          countsAfter ? 1 : 0,
          stamp,
          tripId,
          group.importId,
          payoutBefore,
          ...resolvedIds,
          resolvedIds.length
        ),
    ];
    for (const entry of plan.resolved) {
      const row = group.rows.find((candidate) => Number(candidate.id) === entry.id)!;
      const detail = parseDetail(row.detail)!;
      const stamped = JSON.stringify({ ...detail, [REAPPLY_RESOLVED_KEY]: stamp, resolved_as: entry.as });
      statements.push(
        db
          .prepare(
            `UPDATE import_review_items SET detail = ?
             WHERE id = ? AND detail = ?
               AND EXISTS (SELECT 1 FROM trips WHERE id = ? AND updated_at = ?)`
          )
          .bind(stamped, entry.id, row.detail, tripId, stamp)
      );
    }
    try {
      const results = (await db.batch!(statements)) as { meta?: { changes?: number } }[];
      const tripChanges = Number(results[0]?.meta?.changes ?? 0);
      if (tripChanges !== 1) {
        outcomes.push({ ...base, tripId, status: "skipped", reason: "changed_since_read" });
        continue;
      }
      outcomes.push({ ...common, status: "applied" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcomes.push({
        ...base,
        tripId,
        status: "error",
        reason: /period_closed|car_retired/.test(message) ? (message.match(/period_closed|car_retired/) as RegExpMatchArray)[0] : "write_failed",
      });
    }
  }
  return { outcomes };
}
