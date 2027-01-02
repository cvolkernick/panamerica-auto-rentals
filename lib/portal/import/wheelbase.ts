import { normalizePlateKey } from "../car-path";
import { missingHeaders, parseCsv, rowRecord } from "./csv";
import { classifyDeposit, clockFromSeconds, isIsoDate } from "./dates";
import { parseMoneyOrZero, parseMoneyToCents } from "./money";
import { WHEELBASE_EXTRAS_HEADER } from "../reimbursements";

/** Wheelbase bookings-export column for extra mileage (already inside payout). */
export const WHEELBASE_EXTRA_MILEAGE_HEADER = "Mileage Fee";

/**
 * Wheelbase "Mileage Fee" in cents (0041). Absent column = null (keeps the stored value). Blank = 0;
 * negative = 0; unreadable = null.
 */
export function wheelbaseExtraMileageCents(record: Record<string, string>): number | null {
  if (!(WHEELBASE_EXTRA_MILEAGE_HEADER in record)) return null;
  const text = (record[WHEELBASE_EXTRA_MILEAGE_HEADER] ?? "").trim();
  if (text === "") return 0;
  const value = parseMoneyToCents(text);
  return value === null ? null : Math.max(0, value);
}
import type { MappedPayment, MappedTrip, MapperInput, PlatformMapper, ReviewItem } from "./types";

export const WHEELBASE_RESERVATION_HEADERS = [
  "Booking ID",
  "Status",
  "Vehicle Internal ID",
  "Start",
  "End",
  "Start Time",
  "End Time",
  "Subtotal",
] as const;

export const WHEELBASE_TRANSACTION_HEADERS = [
  "Date",
  "Deposit Date",
  "Reservation",
  "Type",
  "Amount",
  "CC Fee",
  "Wheelbase Fee",
  "Credit",
  "Debit",
] as const;

export const WHEELBASE_KNOWN_TYPES = [
  "Full Reservation Charge",
  "Manual Charge",
  "Remainder Charge",
  "Wheelbase Fee Payment",
] as const;

/**
 * A refund shows up as two rows for the same booking and the same Amount.
 * "Refund" is the renter side (Credit and Debit are both zero). "Reversal" is
 * the payout clawback. Only the Reversal moves money, so a matched pair is
 * counted once, from the Reversal: its Credit/Debit feed payout as exported.
 * A Refund paired with a Withdrawal or Reversal of the same amount is a match
 * even when Debit is the full Amount rather than Amount minus fees.
 *
 * "Withdrawal" is the same payout clawback under another label and behaves
 * exactly like "Reversal". A lone Refund that moves no money at all (Credit,
 * Debit, CC Fee and Wheelbase Fee all zero, for example a renter services fee
 * refund) is renter-side only: it is counted as $0 and not parked.
 *
 * A Refund that itself moves money (non-zero Credit or Debit) stays in review.
 */
export const WHEELBASE_REFUND_TYPES = ["Refund", "Reversal", "Withdrawal"] as const;

/** Row types that carry the payout clawback of a refund (Reversal and its alias Withdrawal). */
export function isClawbackType(typeRaw: string): boolean {
  return typeRaw === "Reversal" || typeRaw === "Withdrawal";
}

const KNOWN_TYPES = new Set<string>(WHEELBASE_KNOWN_TYPES);
const REFUND_TYPES = new Set<string>(WHEELBASE_REFUND_TYPES);
const CHARGE_TYPES = new Set<string>(["Full Reservation Charge", "Manual Charge", "Remainder Charge"]);

export function isKnownWheelbaseType(typeRaw: string): boolean {
  return KNOWN_TYPES.has(typeRaw);
}

/** Wheelbase "Owner Refund" rows: a payout to the owner, or a refund taken out of the payout. See ownerRefundMovement. */
export function isOwnerRefundType(typeRaw: string): boolean {
  return typeRaw.trim().toLowerCase().replace(/[\s_-]+/g, "") === "ownerrefund";
}

export const TRANSACTION_DETAIL_KEYS = [
  "Date",
  "Deposit Date",
  "Type",
  "Charge Type",
  "Amount",
  "CC Fee",
  "Outdoorsy Remitted Taxes",
  "Wheelbase Fee",
  "Renter Fee",
  "Renter Services Fee",
  "International Transaction Fee",
  "Credit",
  "Debit",
  "Partner Commission",
] as const;

export const RESERVATION_DETAIL_KEYS = [
  "Booking ID",
  "Status",
  "Source",
  "Rental ID",
  "Rental Name",
  "Vehicle Internal ID",
  "Start",
  "End",
  "Start Time",
  "End Time",
  "Nights",
  "Rental Amount",
  "Subtotal",
  "Total",
  "Amount Paid",
  "Due",
] as const;

export function bookingIdFromReservation(value: string): string | null {
  const match = /^#([A-Za-z0-9_-]+)/.exec(value.trim());
  return match ? match[1] : null;
}

export function wheelbasePlates(internalId: string): { plate: string | null; candidates: string[] } {
  const raw = internalId.trim();
  if (!raw) return { plate: null, candidates: [] };
  const full = normalizePlateKey(raw);
  const hyphen = raw.lastIndexOf("-");
  const fallbackRaw = hyphen >= 0 ? raw.slice(hyphen + 1).trim() : "";
  const fallback = fallbackRaw ? normalizePlateKey(fallbackRaw) : "";
  const candidates = [full, fallback].filter(
    (value, index, all) => value.length > 0 && all.indexOf(value) === index
  );
  return { plate: raw, candidates };
}

export function plateFallbackText(plate: string | null): string | null {
  if (!plate) return null;
  const hyphen = plate.lastIndexOf("-");
  if (hyphen < 0) return null;
  const fallback = plate.slice(hyphen + 1).trim();
  if (!fallback || normalizePlateKey(fallback) === normalizePlateKey(plate)) return null;
  return fallback;
}

function taxHeader(header: string): boolean {
  return header.trim().endsWith("Tax");
}

function detailFrom(
  record: Record<string, string>,
  keys: readonly string[],
  extra: Record<string, string>
): Record<string, string> {
  const detail: Record<string, string> = {};
  for (const key of keys) {
    if (!(key in record)) continue;
    const value = record[key].trim();
    if (value) detail[key] = value.slice(0, 200);
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value) detail[key] = value.slice(0, 200);
  }
  return detail;
}

function clip(value: string, max: number): string {
  const text = value.trim().replace(/\s+/g, " ");
  return text.length <= max ? text : text.slice(0, max);
}

export type KnownTxn = {
  bookingId: string;
  credit: number;
  debit: number;
  ccFee: number;
  wheelbaseFee: number;
  pending: boolean;
};

/**
 * Owner Refund has two shapes in real Wheelbase exports.
 *
 * 1. A positive Amount with Credit, Debit, CC Fee and Wheelbase Fee all zero.
 *    This is money Wheelbase paid out to the owner: it lands as a bank deposit
 *    (for example +$14.95 on 2026-12-01, and +$254.34 in the 2026-12-17 batch
 *    netted against a fee debit). It is added to the trip's payout.
 *
 * 2. Anything else (a parenthesized or negative Amount, returned fees, or a
 *    Credit/Debit movement) keeps the earlier rule: money returned to the
 *    renter, taken out of that trip's payout. It is never an expense. Sign does
 *    not matter for these rows.
 *
 * For shape 2: when Credit or Debit already show a movement, the deduction is
 * the absolute net. When both are zero, the deduction is |Amount| minus returned
 * card and Wheelbase fees (the same clawback shape as a Reversal), or |Amount|
 * if that would go negative. Returned fees also come off platform fees.
 */
export function ownerRefundMovement(
  amount: number,
  credit: number,
  debit: number,
  ccFee: number,
  wheelbaseFee: number
): Pick<KnownTxn, "credit" | "debit" | "ccFee" | "wheelbaseFee"> {
  if (amount > 0 && credit === 0 && debit === 0 && ccFee === 0 && wheelbaseFee === 0) {
    return { credit: amount, debit: 0, ccFee: 0, wheelbaseFee: 0 };
  }
  const feeAbs = Math.abs(ccFee) + Math.abs(wheelbaseFee);
  let deduction: number;
  if (credit !== 0 || debit !== 0) {
    deduction = Math.abs(credit - debit);
  } else {
    const amountAbs = Math.abs(amount);
    deduction = amountAbs > feeAbs ? amountAbs - feeAbs : amountAbs;
  }
  return {
    credit: 0,
    debit: deduction,
    ccFee: Math.abs(ccFee) === 0 ? 0 : -Math.abs(ccFee),
    wheelbaseFee: Math.abs(wheelbaseFee) === 0 ? 0 : -Math.abs(wheelbaseFee),
  };
}

export type RefundTxn = {
  rowNumber: number;
  /** Withdrawal rows are normalized to "Reversal"; typeRaw keeps the label the file used. */
  type: "Refund" | "Reversal";
  typeRaw?: string;
  /** Caller's own handle for the row (for example a stored review item id). */
  key?: number;
  amountAbs: number;
  credit: number;
  debit: number;
  ccFee: number;
  wheelbaseFee: number;
  pending: boolean;
  detail: Record<string, string>;
};

export type RefundReviewReason =
  | "refund_without_reversal"
  | "reversal_without_refund"
  | "refund_reversal_mismatch";

function refundPairIsConsistent(refund: RefundTxn, reversal: RefundTxn): boolean {
  if (refund.amountAbs <= 0) return false;
  if (refund.credit !== 0 || refund.debit !== 0) return false;
  if (Math.abs(refund.ccFee) !== Math.abs(reversal.ccFee)) return false;
  if (Math.abs(refund.wheelbaseFee) !== Math.abs(reversal.wheelbaseFee)) return false;
  const clawback = reversal.debit - reversal.credit;
  return clawback === reversal.amountAbs - Math.abs(reversal.ccFee) - Math.abs(reversal.wheelbaseFee);
}

/** Cancelled bookings: same Amount, Refund moves no money, clawback is a debit equal to the refund or the refund net of fees. */
function refundPairIsMatchedCancelled(refund: RefundTxn, reversal: RefundTxn): boolean {
  if (refund.amountAbs <= 0) return false;
  if (refund.amountAbs !== reversal.amountAbs) return false;
  if (refund.credit !== 0 || refund.debit !== 0) return false;
  if (reversal.credit !== 0 || reversal.debit <= 0) return false;
  const clawback = reversal.debit - reversal.credit;
  if (clawback === refund.amountAbs) return true;
  const feesMatch =
    Math.abs(refund.ccFee) === Math.abs(reversal.ccFee) &&
    Math.abs(refund.wheelbaseFee) === Math.abs(reversal.wheelbaseFee);
  if (!feesMatch) return false;
  const netOfFees = reversal.amountAbs - Math.abs(reversal.ccFee) - Math.abs(reversal.wheelbaseFee);
  return clawback === netOfFees;
}

/**
 * Pair Refund rows with Reversal rows of the same Amount, in file order.
 * Completed bookings keep the prior reconcile check. Owner/Renter Cancelled
 * bookings accept a same-amount debit clawback equal to the refund or the
 * refund net of platform fees. Unpaired rows stay in review.
 */
export function pairWheelbaseRefunds(
  rows: readonly RefundTxn[],
  options: { cancelled?: boolean } = {}
): {
  applied: Omit<KnownTxn, "bookingId">[];
  review: { row: RefundTxn; reason: RefundReviewReason }[];
  /** Rows consumed by each applied movement: the Reversal/Withdrawal that carried it and its Refund. */
  appliedRows: { refund: RefundTxn; reversal: RefundTxn }[];
  /** Lone Refunds that move no money (renter-side only). Counted as $0 and not parked. */
  renterOnly: RefundTxn[];
} {
  const applied: Omit<KnownTxn, "bookingId">[] = [];
  const appliedRows: { refund: RefundTxn; reversal: RefundTxn }[] = [];
  const renterOnly: RefundTxn[] = [];
  const review: { row: RefundTxn; reason: RefundReviewReason }[] = [];
  const reversals = rows.filter((row) => row.type === "Reversal");
  const used = new Set<RefundTxn>();
  for (const refund of rows) {
    if (refund.type !== "Refund") continue;
    const reversal = reversals.find((row) => !used.has(row) && row.amountAbs === refund.amountAbs);
    if (!reversal) {
      if (refundIsRenterSideOnly(refund)) renterOnly.push(refund);
      else review.push({ row: refund, reason: "refund_without_reversal" });
      continue;
    }
    used.add(reversal);
    const matched = options.cancelled
      ? refundPairIsMatchedCancelled(refund, reversal)
      : refundPairIsConsistent(refund, reversal);
    if (!matched) {
      review.push({ row: refund, reason: "refund_reversal_mismatch" });
      review.push({ row: reversal, reason: "refund_reversal_mismatch" });
      continue;
    }
    appliedRows.push({ refund, reversal });
    applied.push({
      credit: reversal.credit,
      debit: reversal.debit,
      ccFee: -Math.abs(reversal.ccFee),
      wheelbaseFee: -Math.abs(reversal.wheelbaseFee),
      pending: reversal.pending,
    });
  }
  for (const reversal of reversals) {
    if (!used.has(reversal)) review.push({ row: reversal, reason: "reversal_without_refund" });
  }
  review.sort((a, b) => a.row.rowNumber - b.row.rowNumber);
  return { applied, review, appliedRows, renterOnly };
}

/** A Refund with no partner row and no money movement of any kind only affects the renter. */
function refundIsRenterSideOnly(refund: RefundTxn): boolean {
  return refund.credit === 0 && refund.debit === 0 && refund.ccFee === 0 && refund.wheelbaseFee === 0;
}

export function isOwnerOrRenterCancelled(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "owner cancelled" || normalized === "renter cancelled";
}

/**
 * Charge Amounts minus Refund Amounts, in cents. Withdrawal and Reversal rows are the payout
 * clawback of those refunds and are not subtracted again. Null when a needed Amount did not parse.
 */
export function wheelbaseChargeNetCents(chargeCents: number | null, refundCents: number | null): number | null {
  if (chargeCents === null || refundCents === null) return null;
  return chargeCents + refundCents;
}

/**
 * A cancelled trip counts as income only when it kept money (payout above zero), such as a kept
 * cancellation fee. A cancelled trip whose payout is zero or negative (for example a payout that was
 * clawed back) is not income.
 *
 * Owner Cancelled and Renter Cancelled use charge net when it is known: net zero (tolerance 0) is
 * not income; a partial refund keeps the remaining net as income.
 */
export function wheelbaseCountsAsIncome(
  status: string,
  payoutCents: number,
  chargeNetCents?: number | null
): boolean {
  const normalized = status.trim().toLowerCase();
  if (normalized === "returned" || normalized === "completed" || normalized === "complete") return true;
  if (isOwnerOrRenterCancelled(status) && chargeNetCents !== undefined && chargeNetCents !== null) {
    return chargeNetCents > 0;
  }
  if (normalized.includes("cancel")) return payoutCents > 0;
  return payoutCents !== 0;
}

export type PaymentKeyParts = {
  bookingId: string;
  typeRaw: string;
  txnDate: string;
  amountCents: number;
  ccFeeCents: number;
  wheelbaseFeeCents: number;
  creditCents: number;
  debitCents: number;
};

/** Fingerprint base for one transaction row: its own values, not its deposit date. A copy number is appended. */
export function paymentKeyBase(parts: PaymentKeyParts): string {
  return [
    "wb1",
    parts.bookingId,
    parts.typeRaw,
    parts.txnDate,
    parts.amountCents,
    parts.ccFeeCents,
    parts.wheelbaseFeeCents,
    parts.creditCents,
    parts.debitCents,
  ].join("|");
}

/** Deposit Date text to a stored date: null when pending (0001-01-01) or not a usable date. */
export function depositDateOrNull(raw: string): string | null {
  return classifyDeposit(raw) === "deposited" ? raw.trim() : null;
}

function parseWheelbase(
  input: MapperInput
): { ok: true; value: { trips: MappedTrip[]; reviewItems: ReviewItem[] } } | { ok: false; error: string } {
  if (input.file || !input.reservations || !input.transactions) {
    return { ok: false, error: "Wheelbase needs both the bookings file and the transactions file." };
  }
  const reservations = parseCsv(input.reservations.text);
  if (!reservations.ok) return { ok: false, error: `Bookings file: ${reservations.error}` };
  const transactions = parseCsv(input.transactions.text);
  if (!transactions.ok) return { ok: false, error: `Transactions file: ${transactions.error}` };
  const missingReservations = missingHeaders(reservations.table.headers, WHEELBASE_RESERVATION_HEADERS);
  if (missingReservations.length > 0) {
    return {
      ok: false,
      error: `The reservations file is missing required columns: ${missingReservations.join(", ")}.`,
    };
  }
  const missingTransactions = missingHeaders(transactions.table.headers, WHEELBASE_TRANSACTION_HEADERS);
  if (missingTransactions.length > 0) {
    return {
      ok: false,
      error: `The transactions file is missing required columns: ${missingTransactions.join(", ")}.`,
    };
  }

  const taxColumns = reservations.table.headers.filter(taxHeader);
  const reviewItems: ReviewItem[] = [];
  const knownByBooking = new Map<string, KnownTxn[]>();
  const bookingsWithRows = new Set<string>();
  const refundsByBooking = new Map<string, RefundTxn[]>();
  const chargeCentsByBooking = new Map<string, number | null>();
  const refundCentsByBooking = new Map<string, number | null>();
  const chargeLinesByBooking = new Map<string, number>();
  const chargeCreditByBooking = new Map<string, number>();
  const ownerPayoutCreditByBooking = new Map<string, number>();
  const unparsedChargeBookings = new Set<string>();
  const statusByBooking = new Map<string, string>();
  const paymentsByBooking = new Map<string, MappedPayment[]>();

  reservations.table.rows.forEach((cells) => {
    const record = rowRecord(reservations.table.headers, cells);
    const bookingId = clip(record["Booking ID"] ?? "", 64);
    if (bookingId) statusByBooking.set(bookingId, clip(record.Status ?? "", 80));
  });

  const addSignedAmount = (map: Map<string, number | null>, bookingId: string, cents: number | null) => {
    if (map.get(bookingId) === null) return;
    if (cents === null) {
      map.set(bookingId, null);
      return;
    }
    map.set(bookingId, (map.get(bookingId) ?? 0) + cents);
  };
  const copies = new Map<string, number>();
  const addPayment = (parts: PaymentKeyParts, depositRaw: string, payoutCents: number, platformFeesCents: number) => {
    if (payoutCents === 0) return;
    const base = paymentKeyBase(parts);
    const copy = copies.get(base) ?? 0;
    copies.set(base, copy + 1);
    const list = paymentsByBooking.get(parts.bookingId) ?? [];
    list.push({
      fingerprint: base + "|#" + copy,
      typeRaw: parts.typeRaw.slice(0, 80),
      txnDate: isIsoDate(parts.txnDate) ? parts.txnDate : null,
      depositDate: depositDateOrNull(depositRaw),
      payoutCents,
      platformFeesCents,
    });
    paymentsByBooking.set(parts.bookingId, list);
  };

  transactions.table.rows.forEach((cells, index) => {
    const record = rowRecord(transactions.table.headers, cells);
    const rowNumber = index + 2;
    const bookingId = bookingIdFromReservation(record.Reservation ?? "");
    const typeRaw = (record.Type ?? "").trim();
    if (!bookingId) {
      reviewItems.push({
        rowNumber,
        kind: "unmatched_booking",
        externalTripId: null,
        typeRaw: typeRaw || null,
        detail: detailFrom(record, TRANSACTION_DETAIL_KEYS, { reason: "reservation_id_unparsed" }),
      });
      return;
    }
    bookingsWithRows.add(bookingId);
    if (!KNOWN_TYPES.has(typeRaw) && !REFUND_TYPES.has(typeRaw) && !isOwnerRefundType(typeRaw)) {
      reviewItems.push({
        rowNumber,
        kind: "unknown_type",
        externalTripId: bookingId,
        typeRaw: typeRaw || null,
        detail: detailFrom(record, TRANSACTION_DETAIL_KEYS, { bookingId }),
      });
      return;
    }
    const deposit = classifyDeposit(record["Deposit Date"] ?? "");
    const credit = parseMoneyOrZero(record.Credit ?? "");
    const debit = parseMoneyOrZero(record.Debit ?? "");
    const ccFee = parseMoneyOrZero(record["CC Fee"] ?? "");
    const wheelbaseFee = parseMoneyOrZero(record["Wheelbase Fee"] ?? "");
    const isCharge = CHARGE_TYPES.has(typeRaw);
    const chargeAmount = isCharge ? parseMoneyToCents(record.Amount ?? "") : 0;
    const amount =
      REFUND_TYPES.has(typeRaw) || isOwnerRefundType(typeRaw) ? parseMoneyToCents(record.Amount ?? "") : 0;
    const moneyUnparsed =
      deposit === "bad" ||
      credit === null ||
      debit === null ||
      ccFee === null ||
      wheelbaseFee === null ||
      amount === null ||
      chargeAmount === null;
    const chargeMoneyDropped =
      isCharge &&
      (deposit === "bad" || credit === null || debit === null || ccFee === null || wheelbaseFee === null);
    if (moneyUnparsed) {
      if (isCharge) unparsedChargeBookings.add(bookingId);
      if (chargeMoneyDropped) {
        chargeLinesByBooking.set(bookingId, (chargeLinesByBooking.get(bookingId) ?? 0) + 1);
        addSignedAmount(chargeCentsByBooking, bookingId, null);
      }
      if (!isCharge || chargeMoneyDropped) {
        reviewItems.push({
          rowNumber,
          kind: "unparsed",
          externalTripId: bookingId,
          typeRaw,
          detail: detailFrom(record, TRANSACTION_DETAIL_KEYS, {
            bookingId,
            reason: isCharge ? "unparsed_charge" : "unparsed_amount_or_date",
          }),
        });
      }
      // A charge whose Amount alone failed still contributes a parsed Credit/Debit below.
      if (!isCharge || chargeMoneyDropped) return;
    }
    if (credit === null || debit === null || ccFee === null || wheelbaseFee === null || amount === null) return;
    const keyParts: PaymentKeyParts = {
      bookingId,
      typeRaw,
      txnDate: (record.Date ?? "").trim(),
      amountCents: amount !== 0 ? amount : (parseMoneyOrZero(record.Amount ?? "") ?? 0),
      ccFeeCents: ccFee,
      wheelbaseFeeCents: wheelbaseFee,
      creditCents: credit,
      debitCents: debit,
    };
    if (isOwnerRefundType(typeRaw)) {
      const movement = ownerRefundMovement(amount, credit, debit, ccFee, wheelbaseFee);
      addPayment(keyParts, record["Deposit Date"] ?? "", movement.credit - movement.debit, movement.ccFee + movement.wheelbaseFee);
      if (movement.credit > 0) {
        ownerPayoutCreditByBooking.set(
          bookingId,
          (ownerPayoutCreditByBooking.get(bookingId) ?? 0) + movement.credit
        );
      }
      const ownerBucket = knownByBooking.get(bookingId) ?? [];
      ownerBucket.push({
        bookingId,
        ...movement,
        pending: deposit === "pending",
      });
      knownByBooking.set(bookingId, ownerBucket);
      return;
    }
    if (isCharge) {
      chargeLinesByBooking.set(bookingId, (chargeLinesByBooking.get(bookingId) ?? 0) + 1);
      chargeCreditByBooking.set(bookingId, (chargeCreditByBooking.get(bookingId) ?? 0) + credit);
      addSignedAmount(chargeCentsByBooking, bookingId, chargeAmount);
      if (chargeAmount === null) {
        unparsedChargeBookings.add(bookingId);
        reviewItems.push({
          rowNumber,
          kind: "unparsed",
          externalTripId: bookingId,
          typeRaw,
          detail: detailFrom(record, TRANSACTION_DETAIL_KEYS, { bookingId, reason: "unparsed_charge_amount" }),
        });
      }
    }
    if (REFUND_TYPES.has(typeRaw)) {
      if (typeRaw === "Refund") addSignedAmount(refundCentsByBooking, bookingId, amount);
      const refunds = refundsByBooking.get(bookingId) ?? [];
      refunds.push({
        rowNumber,
        type: typeRaw === "Refund" ? "Refund" : "Reversal",
        typeRaw,
        amountAbs: Math.abs(amount),
        credit,
        debit,
        ccFee,
        wheelbaseFee,
        pending: deposit === "pending",
        detail: detailFrom(record, TRANSACTION_DETAIL_KEYS, { bookingId }),
      });
      refundsByBooking.set(bookingId, refunds);
      return;
    }
    addPayment(keyParts, record["Deposit Date"] ?? "", credit - debit, ccFee + wheelbaseFee);
    const bucket = knownByBooking.get(bookingId) ?? [];
    bucket.push({
      bookingId,
      credit,
      debit,
      ccFee,
      wheelbaseFee,
      pending: deposit === "pending",
    });
    knownByBooking.set(bookingId, bucket);
  });

  const applyClawback = (bookingId: string, reversal: RefundTxn) => {
    const bucket = knownByBooking.get(bookingId) ?? [];
    bucket.push({
      bookingId,
      credit: reversal.credit,
      debit: reversal.debit,
      ccFee: -Math.abs(reversal.ccFee),
      wheelbaseFee: -Math.abs(reversal.wheelbaseFee),
      pending: reversal.pending,
    });
    knownByBooking.set(bookingId, bucket);
    addPayment(
      {
        bookingId,
        typeRaw: reversal.typeRaw ?? reversal.type,
        txnDate: reversal.detail.Date ?? "",
        amountCents: -reversal.amountAbs,
        ccFeeCents: reversal.ccFee,
        wheelbaseFeeCents: reversal.wheelbaseFee,
        creditCents: reversal.credit,
        debitCents: reversal.debit,
      },
      reversal.detail["Deposit Date"] ?? "",
      reversal.credit - reversal.debit,
      -Math.abs(reversal.ccFee) - Math.abs(reversal.wheelbaseFee)
    );
  };

  const ownerPayoutsCredited = (bookingId: string) =>
    (chargeCreditByBooking.get(bookingId) ?? 0) + (ownerPayoutCreditByBooking.get(bookingId) ?? 0);

  const bookingClawbacksApply = (bookingId: string): boolean => {
    if (!isOwnerOrRenterCancelled(statusByBooking.get(bookingId) ?? "")) return false;
    if (unparsedChargeBookings.has(bookingId)) return false;
    if ((chargeLinesByBooking.get(bookingId) ?? 0) === 0) return false;
    const chargeNet = wheelbaseChargeNetCents(
      chargeCentsByBooking.has(bookingId) ? (chargeCentsByBooking.get(bookingId) ?? null) : 0,
      refundCentsByBooking.has(bookingId) ? (refundCentsByBooking.get(bookingId) ?? null) : 0
    );
    if (chargeNet !== 0) return false;
    const rows = refundsByBooking.get(bookingId) ?? [];
    const refunds = rows.filter((row) => row.type === "Refund");
    const clawbacks = rows.filter((row) => row.type === "Reversal");
    if (refunds.length === 0 || clawbacks.length === 0) return false;
    if (!refunds.every((row) => row.credit === 0 && row.debit === 0)) return false;
    return clawbacks.every((row) => row.credit === 0 && row.debit > 0);
  };

  const bookingIsFullReversal = (bookingId: string): boolean => {
    if (!bookingClawbacksApply(bookingId)) return false;
    const clawbacks = (refundsByBooking.get(bookingId) ?? []).filter((row) => row.type === "Reversal");
    const clawbackDebits = clawbacks.reduce((sum, row) => sum + (row.debit - row.credit), 0);
    return clawbackDebits === ownerPayoutsCredited(bookingId);
  };

  for (const [bookingId, rows] of refundsByBooking) {
    const cancelled = isOwnerOrRenterCancelled(statusByBooking.get(bookingId) ?? "");
    const clawbacks = rows.filter((row) => row.type === "Reversal");
    if (bookingClawbacksApply(bookingId)) {
      for (const reversal of clawbacks) applyClawback(bookingId, reversal);
      continue;
    }
    const paired = pairWheelbaseRefunds(rows, { cancelled });
    for (const { reversal } of paired.appliedRows) applyClawback(bookingId, reversal);
    for (const { row, reason } of paired.review) {
      reviewItems.push({
        rowNumber: row.rowNumber,
        kind: "unparsed",
        externalTripId: bookingId,
        typeRaw: row.typeRaw ?? row.type,
        detail: { ...row.detail, reason },
      });
    }
  }

  const seen = new Set<string>();
  const trips: MappedTrip[] = [];
  reservations.table.rows.forEach((cells, index) => {
    const record = rowRecord(reservations.table.headers, cells);
    const rowNumber = index + 2;
    const bookingId = clip(record["Booking ID"] ?? "", 64);
    if (!bookingId) {
      trips.push(invalidTrip(rowNumber, null, "missing_trip_id"));
      return;
    }
    if (seen.has(bookingId.toLowerCase())) {
      trips.push(invalidTrip(rowNumber, bookingId, "duplicate_trip_id"));
      return;
    }
    seen.add(bookingId.toLowerCase());
    const known = knownByBooking.get(bookingId) ?? [];
    if (!bookingsWithRows.has(bookingId)) {
      reviewItems.push({
        rowNumber,
        kind: "unmatched_booking",
        externalTripId: bookingId,
        typeRaw: null,
        detail: detailFrom(record, RESERVATION_DETAIL_KEYS, { reason: "no_transactions" }),
      });
      return;
    }
    if (known.length === 0) {
      reviewItems.push({
        rowNumber,
        kind: "unmatched_booking",
        externalTripId: bookingId,
        typeRaw: null,
        detail: detailFrom(record, RESERVATION_DETAIL_KEYS, {
          reason: "no_known_transaction_types",
        }),
      });
      return;
    }
    const status = clip(record.Status ?? "", 80);
    const startDate = (record.Start ?? "").trim();
    const endDate = (record.End ?? "").trim();
    const startClock = clockFromSeconds(record["Start Time"] ?? "");
    const endClock = clockFromSeconds(record["End Time"] ?? "");
    const gross = parseMoneyToCents(record.Subtotal ?? "");
    let tax = 0;
    let taxOk = true;
    for (const header of taxColumns) {
      const parsed = parseMoneyOrZero(record[header] ?? "");
      if (parsed === null) taxOk = false;
      else tax += parsed;
    }
    const plates = wheelbasePlates(record["Vehicle Internal ID"] ?? "");
    const rentalId = clip(record["Rental ID"] ?? "", 64);
    let credit = 0;
    let debit = 0;
    let fees = 0;
    let pendingNet = 0;
    let hasPending = false;
    for (const txn of known) {
      credit += txn.credit;
      debit += txn.debit;
      fees += txn.ccFee + txn.wheelbaseFee;
      if (txn.pending) {
        hasPending = true;
        pendingNet += txn.credit - txn.debit;
      }
    }
    const payout = credit - debit;
    const cancelled = Boolean(status) && isOwnerOrRenterCancelled(status);
    const chargeLines = chargeLinesByBooking.get(bookingId) ?? 0;
    const chargeNet = wheelbaseChargeNetCents(
      chargeCentsByBooking.has(bookingId) ? (chargeCentsByBooking.get(bookingId) ?? null) : 0,
      refundCentsByBooking.has(bookingId) ? (refundCentsByBooking.get(bookingId) ?? null) : 0
    );
    const cancelledNetKnown = cancelled && chargeLines > 0 && chargeNet !== null && !unparsedChargeBookings.has(bookingId);
    const fullReversal = bookingIsFullReversal(bookingId);
    const cancelledNetNegative = cancelledNetKnown && chargeNet < 0;
    if (unparsedChargeBookings.has(bookingId)) {
      reviewItems.push({
        rowNumber,
        kind: "unparsed",
        externalTripId: bookingId,
        typeRaw: null,
        detail: detailFrom(record, RESERVATION_DETAIL_KEYS, {
          reason: cancelled ? "cancelled_unparsed_charge" : "unparsed_charge",
        }),
      });
    }
    if (cancelledNetKnown && chargeNet === 0 && !fullReversal) {
      const rows = refundsByBooking.get(bookingId) ?? [];
      const clawbackDebits = rows
        .filter((row) => row.type === "Reversal")
        .reduce((sum, row) => sum + (row.debit - row.credit), 0);
      const credited = ownerPayoutsCredited(bookingId);
      reviewItems.push({
        rowNumber,
        kind: "unparsed",
        externalTripId: bookingId,
        typeRaw: null,
        detail: detailFrom(record, RESERVATION_DETAIL_KEYS, {
          reason: "cancelled_clawback_mismatch",
          clawbackDebits: String(clawbackDebits),
          creditedPayouts: String(credited),
          differenceCents: String(clawbackDebits - credited),
        }),
      });
    }
    if (cancelled && chargeLines === 0) {
      reviewItems.push({
        rowNumber,
        kind: "unmatched_booking",
        externalTripId: bookingId,
        typeRaw: null,
        detail: detailFrom(record, RESERVATION_DETAIL_KEYS, { reason: "cancelled_without_charges" }),
      });
    }
    if (cancelledNetNegative) {
      reviewItems.push({
        rowNumber,
        kind: "unparsed",
        externalTripId: bookingId,
        typeRaw: null,
        detail: detailFrom(record, RESERVATION_DETAIL_KEYS, { reason: "cancelled_negative_net" }),
      });
    }
    // 0035: raw Addon Amount (absent column = not parsed, keeps the stored value). The double-deduction guard against
    // toll/fuel renter charges runs at commit (lib/portal/reimbursements.ts wheelbaseRetainedExtrasCents).
    const addonText = WHEELBASE_EXTRAS_HEADER in record ? (record[WHEELBASE_EXTRAS_HEADER] ?? "").trim() : null;
    const addon = addonText === null ? null : addonText === "" ? 0 : parseMoneyToCents(addonText);
    let error: string | null = null;
    if (!status) error = "missing_status";
    else if (!isIsoDate(startDate) || !isIsoDate(endDate) || !startClock || !endClock) error = "bad_date";
    else if (gross === null || !taxOk) error = "bad_money";
    trips.push({
      rowNumber,
      externalTripId: bookingId,
      externalVehicleId: plates.plate ? null : rentalId || null,
      vin: null,
      plate: plates.plate,
      plateCandidates: plates.candidates,
      startAt: isIsoDate(startDate) && startClock ? `${startDate} ${startClock}` : null,
      endAt: isIsoDate(endDate) && endClock ? `${endDate} ${endClock}` : null,
      startDate: isIsoDate(startDate) ? startDate : null,
      endDate: isIsoDate(endDate) ? endDate : null,
      status: status || null,
      grossCents: gross,
      platformFeesCents: fees,
      payoutCents: payout,
      taxCents: taxOk ? tax : null,
      deliveryCents: null,
      extrasCents: addon === null ? null : Math.max(0, addon),
      extraMileageCents: wheelbaseExtraMileageCents(record),
      pendingPayoutCents: fullReversal ? 0 : pendingNet,
      hasPending: fullReversal ? false : hasPending,
      countsAsIncome:
        error === null && status
          ? unparsedChargeBookings.has(bookingId) || fullReversal
            ? false
            : wheelbaseCountsAsIncome(
                status,
                payout,
                cancelledNetKnown && chargeNet !== null && chargeNet > 0 ? chargeNet : undefined
              )
          : false,
      error,
      payments: paymentsByBooking.get(bookingId) ?? [],
    });
  });

  for (const bookingId of bookingsWithRows) {
    if (seen.has(bookingId.toLowerCase())) continue;
    reviewItems.push({
      rowNumber: null,
      kind: "unmatched_booking",
      externalTripId: bookingId,
      typeRaw: null,
      detail: { bookingId, reason: "no_reservation" },
    });
  }

  return { ok: true, value: { trips, reviewItems } };
}

function invalidTrip(rowNumber: number, externalTripId: string | null, error: string): MappedTrip {
  return {
    rowNumber,
    externalTripId,
    externalVehicleId: null,
    vin: null,
    plate: null,
    plateCandidates: [],
    startAt: null,
    endAt: null,
    startDate: null,
    endDate: null,
    status: null,
    grossCents: null,
    platformFeesCents: null,
    payoutCents: null,
    taxCents: null,
    deliveryCents: null,
    pendingPayoutCents: 0,
    hasPending: false,
    countsAsIncome: false,
    error,
  };
}

export const wheelbaseMapper: PlatformMapper = {
  platform: "wheelbase",
  label: "Wheelbase",
  canParse(kind, headers) {
    if (kind === "reservations") return missingHeaders(headers, WHEELBASE_RESERVATION_HEADERS).length === 0;
    if (kind === "transactions") return missingHeaders(headers, WHEELBASE_TRANSACTION_HEADERS).length === 0;
    return false;
  },
  parse: parseWheelbase,
};
