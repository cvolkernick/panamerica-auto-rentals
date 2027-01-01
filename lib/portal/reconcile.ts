/**
 * Wheelbase reconciliation (FE-76 PR 3): how a trip's payments tie to the trip. Recomputed every time it is
 * read, after every import and re-apply; never typed in by hand.
 *
 *   Open     the trip has not ended, or it ended and less than the trip total has been deposited (money still
 *            to come), for up to SHORT_BALANCE_FLAG_DAYS days.
 *   Settled  the trip has ended, deposits equal the trip payout to the cent, and nothing is pending.
 *   Flagged  deposits are more than the trip total; or the trip ended more than SHORT_BALANCE_FLAG_DAYS days
 *            ago and is still short; or a payment's booking id has no trip.
 */
import type { PortalD1 } from "./d1";
import { formatUsdFromCents } from "./ledger";
import { WHEELBASE_PAYMENT_CUTOVER } from "./payout-statements";
import { listPaymentsForBookings, isMissingPaymentsTable } from "./wheelbase-payments";
import { wheelbasePartlyPaid, wheelbaseRenterDueCents } from "./reimbursements";

/** Days after a trip ends before a short balance is flagged (Chris, 2026-12-09). */
export const SHORT_BALANCE_FLAG_DAYS = 7;

export type ReconcileStatus = "open" | "settled" | "flagged";

export type Reconcile = { status: ReconcileStatus; reason: string };

function daysBetween(from: string, to: string): number {
  const a = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((b - a) / 86_400_000);
}

export function reconcileTrip(
  input: {
    endDate: string | null;
    tripPayoutCents: number;
    depositedCents: number;
    pendingCount: number;
    /** Wheelbase payout is below the booking subtotal: the renter still owes money. */
    partlyPaid?: boolean;
    /** Renter balance still due, when known. Missing on a partly paid booking still counts as short. */
    renterDueCents?: number;
  },
  today: string
): Reconcile {
  const ended = input.endDate !== null && input.endDate <= today;
  const depositShort = input.tripPayoutCents - input.depositedCents;
  const renterDue = input.partlyPaid ? Math.max(0, input.renterDueCents ?? 0) : 0;
  const short = depositShort > 0 ? depositShort : renterDue > 0 ? renterDue : input.partlyPaid ? 1 : depositShort;
  if (depositShort < 0) {
    return { status: "flagged", reason: "Deposits are " + formatUsdFromCents(-depositShort) + " more than the trip total." };
  }
  if (!ended) {
    return { status: "open", reason: short > 0 ? formatUsdFromCents(short) + " still to come." : "Trip has not ended." };
  }
  if (short === 0) {
    if (input.pendingCount > 0) {
      return { status: "flagged", reason: "Paid in full, but a pending payment would pay more than the trip total." };
    }
    return { status: "settled", reason: "Paid in full." };
  }
  const days = daysBetween(input.endDate as string, today);
  if (days > SHORT_BALANCE_FLAG_DAYS) {
    return {
      status: "flagged",
      reason: "Still " + formatUsdFromCents(short) + " short " + days + " days after the trip ended.",
    };
  }
  return { status: "open", reason: formatUsdFromCents(short) + " still to come." };
}

export type ReconciliationRow = {
  bookingId: string;
  tripId: number | null;
  carId: number | null;
  licensePlate: string | null;
  startDate: string | null;
  endDate: string | null;
  status: string | null;
  tripPayoutCents: number | null;
  depositedCents: number;
  pendingCents: number;
  stillToComeCents: number;
  paymentCount: number;
  reconcile: Reconcile;
};

const ORDER: Record<ReconcileStatus, number> = { flagged: 0, open: 1, settled: 2 };

/** Every Wheelbase trip from the cutover that has stored payments, plus payments whose booking has no trip. */
export async function wheelbaseReconciliation(db: PortalD1, today: string): Promise<{ ready: boolean; rows: ReconciliationRow[] }> {
  let bookingIds: string[];
  try {
    bookingIds = (
      await db.prepare(`SELECT DISTINCT booking_id FROM wheelbase_payments WHERE platform = 'wheelbase'`).bind().all<{ booking_id: string }>()
    ).results.map((row) => row.booking_id);
  } catch (error) {
    if (isMissingPaymentsTable(error)) return { ready: false, rows: [] };
    throw error;
  }
  const payments = await listPaymentsForBookings(db, bookingIds);
  const trips = new Map<string, { id: number; car_id: number; license_plate: string | null; start_date: string; end_date: string | null; status: string; payout_cents: number; gross_cents: number | null; tax_cents: number | null }>();
  for (let i = 0; i < bookingIds.length; i += 80) {
    const part = bookingIds.slice(i, i + 80);
    const result = await db
      .prepare(
        `SELECT t.id, t.car_id, c.license_plate, t.external_trip_id, t.start_date, t.end_date, t.status, t.payout_cents, t.gross_cents, t.tax_cents
           FROM trips t LEFT JOIN cars c ON c.id = t.car_id
          WHERE t.platform = 'wheelbase' AND t.external_trip_id IN (@@MARKS@@)`.replace("@@MARKS@@", part.map(() => "?").join(", "))
      )
      .bind(...part)
      .all<{ id: number; car_id: number; license_plate: string | null; external_trip_id: string; start_date: string; end_date: string | null; status: string; payout_cents: number; gross_cents: number | null; tax_cents: number | null }>();
    for (const row of result.results) trips.set(row.external_trip_id, row);
  }
  const rows: ReconciliationRow[] = [];
  for (const bookingId of bookingIds) {
    const list = payments.get(bookingId) ?? [];
    const deposited = list.filter((p) => p.depositDate !== null).reduce((sum, p) => sum + p.payoutCents, 0);
    const pendingRows = list.filter((p) => p.depositDate === null);
    const pending = pendingRows.reduce((sum, p) => sum + p.payoutCents, 0);
    const trip = trips.get(bookingId);
    if (!trip) {
      rows.push({
        bookingId, tripId: null, carId: null, licensePlate: null, startDate: null, endDate: null, status: null,
        tripPayoutCents: null, depositedCents: deposited, pendingCents: pending, stillToComeCents: 0, paymentCount: list.length,
        reconcile: { status: "flagged", reason: "Payments on file, but no trip has this booking number." },
      });
      continue;
    }
    if ((trip.end_date ?? trip.start_date) < WHEELBASE_PAYMENT_CUTOVER) continue;
    const payout = Number(trip.payout_cents);
    const money = {
      platform: "wheelbase",
      payout_cents: payout,
      tax_cents: trip.tax_cents,
      gross_cents: trip.gross_cents,
    };
    const partlyPaid = wheelbasePartlyPaid(money);
    const renterDueCents = wheelbaseRenterDueCents(money);
    const depositShort = Math.max(0, payout - deposited);
    rows.push({
      bookingId,
      tripId: Number(trip.id),
      carId: Number(trip.car_id),
      licensePlate: trip.license_plate,
      startDate: trip.start_date,
      endDate: trip.end_date,
      status: trip.status,
      tripPayoutCents: payout,
      depositedCents: deposited,
      pendingCents: pending,
      stillToComeCents: Math.max(depositShort, renterDueCents),
      paymentCount: list.length,
      reconcile: reconcileTrip({
        endDate: trip.end_date,
        tripPayoutCents: payout,
        depositedCents: deposited,
        pendingCount: pendingRows.length,
        partlyPaid,
        renterDueCents,
      }, today),
    });
  }
  rows.sort((a, b) =>
    ORDER[a.reconcile.status] !== ORDER[b.reconcile.status]
      ? ORDER[a.reconcile.status] - ORDER[b.reconcile.status]
      : (a.endDate ?? "") < (b.endDate ?? "") ? -1 : (a.endDate ?? "") > (b.endDate ?? "") ? 1 : a.bookingId < b.bookingId ? -1 : 1
  );
  return { ready: true, rows };
}
