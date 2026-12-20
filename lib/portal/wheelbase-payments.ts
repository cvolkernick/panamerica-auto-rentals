/**
 * Wheelbase payments (FE-76). Each Wheelbase transaction that moves payout money is kept as its own row,
 * linked to its trip by platform + booking id. See migrations/0027_wheelbase_payments.sql.
 *
 * Rules:
 *   - Preview stages the parsed payments with the import. Commit copies the payments of the trips it actually
 *     wrote (not skipped lines, not lines left in review) into wheelbase_payments.
 *   - Dedupe is by fingerprint. The deposit date is not part of the fingerprint, so a pending payment is
 *     updated in place once it is deposited. A deposited payment is never turned back into a pending one.
 *     Re-importing the same row also refreshes its payout and platform fees from the current parser rules.
 *   - Nothing here deletes or zeroes a stored payment. A later file that leaves a row out changes nothing.
 *   - Before migration 0027 every function is a no-op, so imports behave exactly as before.
 */
import type { PortalD1 } from "./d1";
import type { MappedPayment } from "./import/types";
import type { PaymentInput } from "./payout-statements";
import { linkReimbursementPayments, listReimbursementAttempts } from "./reimbursements";

export function isMissingPaymentsTable(error: unknown): boolean {
  return /no such table:\s*(main\.)?wheelbase_(import_)?payments/i.test(error instanceof Error ? error.message : String(error));
}

/** Stage one trip's parsed payments with a preview import. Returns false when the table is missing (pre-0027). */
export async function insertImportPayments(
  db: PortalD1,
  importId: number,
  bookingId: string,
  tripDays: number | null,
  payments: readonly MappedPayment[]
): Promise<boolean> {
  for (const payment of payments) {
    try {
      await db
        .prepare(
          `INSERT INTO wheelbase_import_payments (
             import_id, booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, platform_fees_cents, trip_days
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(import_id, fingerprint) DO NOTHING`
        )
        .bind(
          importId,
          bookingId,
          payment.fingerprint,
          payment.typeRaw,
          payment.txnDate,
          payment.depositDate,
          payment.payoutCents,
          payment.platformFeesCents,
          tripDays
        )
        .run();
    } catch (error) {
      if (isMissingPaymentsTable(error)) return false;
      throw error;
    }
  }
  return true;
}

/**
 * Copy the staged payments of the committed bookings into wheelbase_payments. Idempotent: an existing
 * fingerprint only picks up a deposit date (pending to deposited, or a corrected deposit date) and the
 * latest import id. Returns the rows D1 reports changed, or null before migration 0027.
 */
export async function commitImportPayments(
  db: PortalD1,
  importId: number,
  bookingIds: readonly string[]
): Promise<number | null> {
  let changed = 0;
  for (const bookingId of [...new Set(bookingIds)]) {
    try {
      const result = await db
        .prepare(
          `INSERT INTO wheelbase_payments (
             platform, booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, platform_fees_cents,
             trip_days, first_import_id, last_import_id
           )
           SELECT 'wheelbase', booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, platform_fees_cents,
                  trip_days, import_id, import_id
             FROM wheelbase_import_payments
            WHERE import_id = ? AND booking_id = ?
           ON CONFLICT(fingerprint) DO UPDATE SET
             deposit_date = COALESCE(excluded.deposit_date, wheelbase_payments.deposit_date),
             -- The fingerprint is built from the row's own CSV values, so the same row re-imported is the same
             -- payment. Refresh its money so a corrected parser rule (for example the Owner Refund sign fix)
             -- reaches payments that were stored by an earlier import.
             payout_cents = excluded.payout_cents,
             platform_fees_cents = excluded.platform_fees_cents,
             last_import_id = excluded.last_import_id,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
        )
        .bind(importId, bookingId)
        .run();
      changed += Number(result.meta.changes ?? 0);
    } catch (error) {
      if (isMissingPaymentsTable(error)) return null;
      throw error;
    }
  }
  return changed;
}

export type StoredPayment = {
  id: number;
  bookingId: string;
  typeRaw: string;
  txnDate: string | null;
  /** null = pending. */
  depositDate: string | null;
  payoutCents: number;
  platformFeesCents: number;
  tripDays: number | null;
};

type StoredPaymentRow = {
  id: number;
  booking_id: string;
  type_raw: string;
  txn_date: string | null;
  deposit_date: string | null;
  payout_cents: number;
  platform_fees_cents: number;
  trip_days: number | null;
};

const CHUNK = 80;

/** Stored payments for these Wheelbase booking ids, grouped by booking id. Empty before migration 0027. */
export async function listPaymentsForBookings(
  db: PortalD1,
  bookingIds: readonly string[]
): Promise<Map<string, StoredPayment[]>> {
  const out = new Map<string, StoredPayment[]>();
  const ids = [...new Set(bookingIds)].filter((id) => id.length > 0);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    let rows: StoredPaymentRow[];
    try {
      rows = (
        await db
          .prepare(
            `SELECT id, booking_id, type_raw, txn_date, deposit_date, payout_cents, platform_fees_cents, trip_days
               FROM wheelbase_payments
              WHERE platform = 'wheelbase' AND booking_id IN (${part.map(() => "?").join(", ")})
              ORDER BY booking_id, id`
          )
          .bind(...part)
          .all<StoredPaymentRow>()
      ).results;
    } catch (error) {
      if (isMissingPaymentsTable(error)) return new Map();
      throw error;
    }
    for (const row of rows) {
      const list = out.get(row.booking_id) ?? [];
      list.push({
        id: Number(row.id),
        bookingId: row.booking_id,
        typeRaw: row.type_raw,
        txnDate: row.txn_date,
        depositDate: row.deposit_date,
        payoutCents: Number(row.payout_cents),
        platformFeesCents: Number(row.platform_fees_cents),
        tripDays: row.trip_days === null ? null : Number(row.trip_days),
      });
      out.set(row.booking_id, list);
    }
  }
  return out;
}

/** Stored payments as statement inputs, for the Wheelbase trips in a list. Empty before migration 0027. */
export async function paymentInputsForTrips(
  db: PortalD1,
  trips: readonly { platform: string; externalTripId: string }[]
): Promise<Map<string, PaymentInput[]>> {
  const ids = trips.filter((trip) => trip.platform === "wheelbase").map((trip) => trip.externalTripId);
  const out = new Map<string, PaymentInput[]>();
  if (ids.length === 0) return out;
  const stored = await listPaymentsForBookings(db, ids);
  // 0034: Manual Charge deposits of toll/fuel renter charges are reimbursements, not owner income.
  const attempts = stored.size > 0 ? await listReimbursementAttempts(db, [...stored.keys()]) : new Map();
  for (const [bookingId, rows] of stored) {
    const reimbursed = linkReimbursementPayments(rows, attempts.get(bookingId) ?? []);
    out.set(
      bookingId,
      rows.map((row) => ({
        id: row.id,
        depositDate: row.depositDate,
        txnDate: row.txnDate,
        payoutCents: row.payoutCents,
        tripDays: row.tripDays,
        ...(reimbursed.has(row.id) ? { reimbursement: true } : {}),
      }))
    );
  }
  return out;
}

