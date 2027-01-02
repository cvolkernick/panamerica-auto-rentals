/**
 * Reimbursements (Chris, 2026-12-12): tolls, gas and EV charging a renter pays back are reimbursements of
 * business expenses, not owner earnings. They are taken out of owner income, the management-fee base and the
 * manager-pay base everywhere. See docs/reimbursements.md and migrations/0034_trip_reimbursements.sql.
 *
 *   Turo:      trips.reimbursement_cents = Tolls & tickets + Gas reimbursement + Gas fee + On-trip EV charging
 *              + Post-trip EV charging (inside Total earnings, like Delivery).
 *   Wheelbase: a "Manual Charge" payment that is the deposit of a successful card attempt on a toll or fuel
 *              renter charge of the same booking. Other Manual Charge rows (rental add-ons) stay owner income.
 */
import type { PortalD1 } from "./d1";

/** Turo trip earnings columns that are reimbursements, summed into reimbursement_cents. */
export const TURO_REIMBURSEMENT_HEADERS = [
  "Tolls & tickets",
  "Gas reimbursement",
  "On-trip EV charging",
  "Post-trip EV charging",
  "Gas fee",
] as const;

/** Turo trip earnings column for trip extras (for example prepaid refuel), kept by Panamerica (0035). */
export const TURO_EXTRAS_HEADER = "Extras";

/** Wheelbase bookings-export column for add-ons (prepaid add-ons and post-trip toll/fuel charges), 0035. */
export const WHEELBASE_EXTRAS_HEADER = "Addon Amount";

/** renter_charges types that are reimbursements (tolls; fuel covers gas and EV charging). */
export const REIMBURSEMENT_CHARGE_TYPES = ["toll", "fuel"] as const;

/** Wheelbase transaction type a toll or fuel card charge is deposited as. */
export const WHEELBASE_MANUAL_CHARGE = "Manual Charge";

/**
 * A successful attempt's deposit lands within this many days after the attempt's UTC date (or one day
 * before it, when Wheelbase dates it in another zone).
 */
export const ATTEMPT_MATCH_DAYS_AFTER = 5;
export const ATTEMPT_MATCH_DAYS_BEFORE = 1;

function cents(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Stored reimbursement, never negative. Missing (pre-0034 row shape) = 0. */
export function reimbursementOf(row: { reimbursement_cents?: number | null }): number {
  return Math.max(0, cents(row.reimbursement_cents));
}

type TripMoneyRow = {
  platform?: string | null;
  payout_cents?: number | null;
  tax_cents?: number | null;
  delivery_cents?: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  gross_cents?: number | null;
};

/**
 * Pass-through tax inside the payout. Shared by statements, ADR, and every other owner-income reader
 * so the two cannot diverge.
 *
 * Wheelbase payout is the transaction credit minus debit, and that credit includes the tax the guest
 * actually paid. On a fully paid booking the payout is at least the booking subtotal (gross), so the
 * stored tax is subtracted in full. When the payout is below the subtotal, part of the booking was
 * never collected (booking 17348337: $413.75 paid of $791.76, $378.01 still due), yet tax_cents is the
 * tax on the whole booking, including the unpaid part. Only the collected share is in the payout, so
 * the tax comes off in proportion: tax x payout / gross. Other platforms store no tax.
 */
export function passThroughTaxCents(trip: {
  payoutCents: number;
  taxCents?: number | null;
  grossCents?: number | null;
  platform?: string | null;
}): number {
  const tax = trip.taxCents ?? 0;
  const gross = trip.grossCents ?? null;
  const wheelbase = (trip.platform ?? "").trim().toLowerCase() === "wheelbase";
  if (!wheelbase || tax <= 0 || gross === null || gross <= 0 || trip.payoutCents <= 0 || trip.payoutCents >= gross) {
    return tax;
  }
  return Math.min(tax, Math.round((tax * trip.payoutCents) / gross));
}

/**
 * Stored stand-in for the renter balance due. Amount Paid and Due are not stored on trips, so this is
 * booking total (subtotal + tax) minus collected payout. Zero when the booking is not partly paid.
 */
export function wheelbaseRenterDueCents(row: {
  platform?: string | null;
  payout_cents?: number | null;
  tax_cents?: number | null;
  gross_cents?: number | null;
}): number {
  if (!wheelbasePartlyPaid(row)) return 0;
  return Math.max(0, cents(row.gross_cents) + cents(row.tax_cents) - Number(row.payout_cents ?? 0));
}

/** Wheelbase payout is below the booking subtotal: the renter still owes part of the booking. */
export function wheelbasePartlyPaid(row: {
  platform?: string | null;
  payout_cents?: number | null;
  payoutCents?: number | null;
  gross_cents?: number | null;
  grossCents?: number | null;
}): boolean {
  const platform = (row.platform ?? "").trim().toLowerCase();
  const payout = Number(row.payout_cents ?? row.payoutCents ?? 0);
  const gross = row.gross_cents ?? row.grossCents ?? null;
  return platform === "wheelbase" && payout > 0 && gross !== null && gross > 0 && payout < gross;
}

/**
 * Retained extras (0035), never negative. Missing (pre-0035 row shape) = 0.
 * A partly paid Wheelbase booking whose payout does not cover the subtotal excluding the addon
 * (payout <= gross - addon) never collected that addon, so retained extras are 0. Fully paid
 * bookings keep the stored extras.
 */
export function extrasOf(row: TripMoneyRow): number {
  const stored = Math.max(0, cents(row.extras_cents));
  if (stored === 0) return 0;
  if (!wheelbasePartlyPaid(row)) return stored;
  const gross = cents(row.gross_cents);
  const payout = Number(row.payout_cents ?? 0);
  if (payout <= gross - stored) return 0;
  return stored;
}

/** Extra mileage (0041), never negative. Missing (pre-0041 row shape) = 0. Owner income; fee-base carve-out is date-gated. */
export function extraMileageOf(row: { extra_mileage_cents?: number | null }): number {
  return Math.max(0, cents(row.extra_mileage_cents));
}

/** Everything inside payout that is not the owner's: pass-through tax + delivery + reimbursements + retained extras. */
export function passThroughOf(row: TripMoneyRow): number {
  const tax = passThroughTaxCents({
    payoutCents: Number(row.payout_cents ?? 0),
    taxCents: row.tax_cents,
    grossCents: row.gross_cents,
    platform: row.platform,
  });
  return tax + cents(row.delivery_cents) + reimbursementOf(row) + extrasOf(row);
}

/**
 * Wheelbase double-deduction guard (0035). Wheelbase's Addon Amount holds prepaid add-ons AND the post-trip toll/fuel
 * renter charges added to the booking (verified on prod 2026-12-12: both non-zero Addon Amounts equal the toll / fuel
 * renter_charges amount_cents exactly). The deposits of those charges are already PR #128 reimbursements, and an
 * uncollected one never reached payout at all, so every toll/fuel renter charge on the booking (pre-tax amount_cents,
 * any status) comes off the add-on first. What is left is a retained extra, capped at payout - tax so it can never
 * take more than the booking's own owner-side money.
 */
export function wheelbaseRetainedExtrasCents(input: {
  addonCents: number | null | undefined;
  tollFuelChargesCents: number;
  payoutCents: number | null | undefined;
  taxCents: number | null | undefined;
  grossCents?: number | null | undefined;
}): number | null {
  if (input.addonCents === null || input.addonCents === undefined) return null;
  const net = Math.max(0, input.addonCents - Math.max(0, input.tollFuelChargesCents));
  const payout = cents(input.payoutCents);
  const gross = input.grossCents;
  // Partly paid and the payout does not cover the subtotal excluding the addon: the addon was not collected.
  if (gross !== null && gross !== undefined && payout > 0 && payout < gross && payout <= gross - net) {
    return 0;
  }
  const cap = Math.max(0, payout - cents(input.taxCents));
  return Math.min(net, cap);
}

/** Owner income (and the management-fee base): payout - pass-through tax - delivery - reimbursements - retained extras. */
export function ownerIncomeOf(row: TripMoneyRow & { payout_cents: number }): number {
  return Number(row.payout_cents) - passThroughOf(row);
}

const READY = new WeakSet<object>();

/**
 * True once migration 0034 is applied (trips.reimbursement_cents exists). Only a positive answer is cached, so a
 * database migrated while running is picked up on the next call. Before 0034 every reader treats
 * reimbursements as 0 and every writer leaves the column out, so nothing breaks if the deploy lands first.
 */
export async function reimbursementColumnReady(db: PortalD1): Promise<boolean> {
  if (READY.has(db)) return true;
  try {
    await db.prepare("SELECT reimbursement_cents FROM trips LIMIT 0").all();
    READY.add(db);
    return true;
  } catch (error) {
    if (/no such column/i.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

const EXTRAS_READY = new WeakSet<object>();
const EXTRA_MILEAGE_READY = new WeakSet<object>();

/**
 * Which trip money columns exist: false = pre-0034, "0034" = reimbursement_cents only, "0035" = also extras_cents,
 * "0041" = also extra_mileage_cents.
 */
export type TripMoneyColumns = false | "0034" | "0035" | "0041";

/** True when extras_cents exists (0035 or later). */
export function extrasColumnsReady(ready: boolean | TripMoneyColumns): boolean {
  return ready === "0035" || ready === "0041";
}

/** True when extra_mileage_cents exists (0041). */
export function extraMileageColumnsReady(ready: boolean | TripMoneyColumns): boolean {
  return ready === "0041";
}

/** reimbursementColumnReady plus migrations 0035 and 0041. Only a positive answer is cached. */
export async function tripMoneyColumns(db: PortalD1): Promise<TripMoneyColumns> {
  if (!(await reimbursementColumnReady(db))) return false;
  if (EXTRA_MILEAGE_READY.has(db)) return "0041";
  if (!EXTRAS_READY.has(db)) {
    try {
      // One probe for both later columns so a fully migrated database stays at the same query count as 0035.
      await db.prepare("SELECT extras_cents, extra_mileage_cents FROM trips LIMIT 0").all();
      EXTRAS_READY.add(db);
      EXTRA_MILEAGE_READY.add(db);
      return "0041";
    } catch (error) {
      if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
    try {
      await db.prepare("SELECT extras_cents FROM trips LIMIT 0").all();
      EXTRAS_READY.add(db);
    } catch (error) {
      if (/no such column/i.test(error instanceof Error ? error.message : String(error))) return "0034";
      throw error;
    }
  }
  try {
    await db.prepare("SELECT extra_mileage_cents FROM trips LIMIT 0").all();
    EXTRA_MILEAGE_READY.add(db);
    return "0041";
  } catch (error) {
    if (/no such column/i.test(error instanceof Error ? error.message : String(error))) return "0035";
    throw error;
  }
}

const SUM_REIMB = "COALESCE(SUM(reimbursement_cents), 0) AS reimbursement_cents";
const SUM_EXTRAS = "COALESCE(SUM(extras_cents), 0) AS extras_cents";

/**
 * A SELECT that reads reimbursement_cents, rewritten to read NULL (= 0) before migration 0034. With 0035 every
 * reimbursement_cents column also brings extras_cents next to it (and a SUM brings SUM(extras_cents)); before 0035
 * extras_cents is simply absent and reads as 0 through extrasOf(). With 0041 extra_mileage_cents is brought next
 * to extras_cents the same way.
 */
export function selectReimbursement(sql: string, ready: boolean | TripMoneyColumns): string {
  if (extrasColumnsReady(ready)) {
    const HOLD = "\u0000SUM\u0000";
    let out = sql
      .split(SUM_REIMB)
      .join(HOLD)
      .replace(/(?<!AS )\b(\w+\.)?reimbursement_cents\b/g, (_match, prefix: string | undefined) => (prefix ?? "") + "reimbursement_cents, " + (prefix ?? "") + "extras_cents")
      .split(HOLD)
      .join(SUM_REIMB + ", " + SUM_EXTRAS);
    if (ready === "0041") {
      const HOLD_EXTRAS = "\u0000SUMEX\u0000";
      out = out
        .split(SUM_EXTRAS)
        .join(HOLD_EXTRAS)
        .replace(/(?<!AS )\b(\w+\.)?extras_cents\b/g, (_match, prefix: string | undefined) => (prefix ?? "") + "extras_cents, " + (prefix ?? "") + "extra_mileage_cents")
        .split(HOLD_EXTRAS)
        .join(SUM_EXTRAS + ", COALESCE(SUM(extra_mileage_cents), 0) AS extra_mileage_cents");
    }
    return out;
  }
  if (ready) return sql;
  return sql
    .replace(/COALESCE\(SUM\(reimbursement_cents\), 0\) AS reimbursement_cents/g, "0 AS reimbursement_cents")
    .replace(/(?<!AS )\b(\w+\.)?reimbursement_cents\b/g, "NULL AS reimbursement_cents");
}

/**
 * An INSERT/upsert that writes reimbursement_cents, rewritten to leave it out before migration 0034 (callers
 * drop the matching bind values the same way).
 */
export function withoutReimbursementWrite(sql: string, ready: boolean | TripMoneyColumns): string {
  if (ready) return sql;
  return sql
    .replace("delivery_cents, reimbursement_cents,", "delivery_cents,")
    .replace("COALESCE(?, 0), ", "")
    .replace(/, \?\)$/m, ")")
    .replace(/\n[^\n]*-- 0034:[^\n]*\n[^\n]*reimbursement_cents = CASE[^\n]*/, "");
}

export type ReimbursementAttempt = {
  chargeId: number;
  attemptId: number;
  bookingId: string;
  /** Card amount charged, tax included (what Wheelbase grosses before its card fee). */
  amountCents: number;
  /** UTC date of the attempt, YYYY-MM-DD. */
  attemptDate: string;
};

export type LinkablePayment = {
  id: number;
  typeRaw: string;
  txnDate: string | null;
  payoutCents: number;
  platformFeesCents: number;
};

function dayNumber(date: string): number {
  return Math.round(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86400000);
}

/**
 * Ids of the Manual Charge payments of one booking that are reimbursements. Each successful attempt claims at
 * most one payment: same booking, Manual Charge, gross (payout + card fee) equal to the attempt amount, txn date
 * within the window; the closest date wins, then the lowest id. A payment is claimed at most once, so a partial
 * payment matches only its own deposit and two equal add-ons are never both taken by one attempt.
 */
export function linkReimbursementPayments(
  payments: readonly LinkablePayment[],
  attempts: readonly ReimbursementAttempt[]
): Set<number> {
  const claimed = new Set<number>();
  const ordered = [...attempts].sort((a, b) =>
    a.attemptDate !== b.attemptDate ? (a.attemptDate < b.attemptDate ? -1 : 1) : a.attemptId - b.attemptId
  );
  for (const attempt of ordered) {
    const at = dayNumber(attempt.attemptDate);
    let best: { id: number; distance: number } | null = null;
    for (const payment of payments) {
      if (claimed.has(payment.id) || payment.typeRaw !== WHEELBASE_MANUAL_CHARGE || !payment.txnDate) continue;
      if (payment.payoutCents + payment.platformFeesCents !== attempt.amountCents) continue;
      const offset = dayNumber(payment.txnDate) - at;
      if (offset < -ATTEMPT_MATCH_DAYS_BEFORE || offset > ATTEMPT_MATCH_DAYS_AFTER) continue;
      const distance = Math.abs(offset);
      if (!best || distance < best.distance || (distance === best.distance && payment.id < best.id)) {
        best = { id: payment.id, distance };
      }
    }
    if (best) claimed.add(best.id);
  }
  return claimed;
}

export function isMissingRenterChargesTable(error: unknown): boolean {
  return /no such table:\s*(main\.)?renter_charge(s|_attempts)\b/i.test(error instanceof Error ? error.message : String(error));
}

const CHUNK = 80;

/** Successful card attempts on Wheelbase toll/fuel renter charges, by booking id. Empty before migration 0031. */
export async function listReimbursementAttempts(
  db: PortalD1,
  bookingIds: readonly string[]
): Promise<Map<string, ReimbursementAttempt[]>> {
  const out = new Map<string, ReimbursementAttempt[]>();
  const ids = [...new Set(bookingIds)].filter((id) => id.length > 0);
  const types = REIMBURSEMENT_CHARGE_TYPES.map(() => "?").join(", ");
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    let rows: { charge_id: number; attempt_id: number; booking_id: string; amount_cents: number; attempted_at: string }[];
    try {
      rows = (
        await db
          .prepare(
            `SELECT c.id AS charge_id, a.id AS attempt_id, c.booking_id, a.amount_cents, a.attempted_at
               FROM renter_charges c JOIN renter_charge_attempts a ON a.charge_id = c.id
              WHERE c.platform = 'wheelbase' AND c.type IN (${types}) AND a.result = 'success'
                AND c.booking_id IN (${part.map(() => "?").join(", ")})
              ORDER BY a.attempted_at, a.id`
          )
          .bind(...REIMBURSEMENT_CHARGE_TYPES, ...part)
          .all<{ charge_id: number; attempt_id: number; booking_id: string; amount_cents: number; attempted_at: string }>()
      ).results;
    } catch (error) {
      if (isMissingRenterChargesTable(error)) return new Map();
      throw error;
    }
    for (const row of rows) {
      const list = out.get(row.booking_id) ?? [];
      list.push({
        chargeId: Number(row.charge_id),
        attemptId: Number(row.attempt_id),
        bookingId: row.booking_id,
        amountCents: Number(row.amount_cents),
        attemptDate: String(row.attempted_at).slice(0, 10),
      });
      out.set(row.booking_id, list);
    }
  }
  return out;
}
