/**
 * Payment-month money for the car report and the team-store monthly summaries.
 *
 * Same rule as owner statements (FE-76): from WHEELBASE_PAYMENT_CUTOVER, a Wheelbase trip with
 * stored payments counts the money deposited in each month. Trips with no stored payments, Turo
 * trips, and trips that ended before the cutover keep the trip-end rule. Reuses expandPaymentTrips
 * so tax split, reimbursement stripping, and countsAsTrip stay in one place.
 */
import type { PortalD1 } from "./d1";
import { todayEastern } from "./ledger";
import {
  expandPaymentTrips,
  splitProportionally,
  usesPayments,
  withoutReimbursements,
  WHEELBASE_PAYMENT_CUTOVER,
  type PaymentInput,
  type PaymentTripLine,
} from "./payout-statements";
import {
  extraMileageOf,
  extrasOf,
  ownerIncomeOf,
  passThroughOf,
  passThroughTaxCents,
  reimbursementOf,
  selectReimbursement,
  tripMoneyColumns,
  wheelbasePartlyPaid,
  wheelbaseRenterDueCents,
  type TripMoneyColumns,
} from "./reimbursements";
import { tripStatementDate, type StatementTripInput } from "./statement";
import { paymentInputsForTrips } from "./wheelbase-payments";

export type MoneyTripRow = {
  id: number;
  platform: string;
  external_trip_id: string;
  start_at: string | null;
  end_at: string | null;
  start_date: string;
  end_date: string | null;
  status: string;
  counts_as_income: number;
  gross_cents: number | null;
  platform_fees_cents: number | null;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  extra_mileage_cents?: number | null;
  pending_payout_cents: number | null;
  has_pending: number;
};

export type AttributedMoneyLine = {
  row: MoneyTripRow;
  statementDate: string;
  countsAsIncome: boolean;
  countsAsTrip: boolean;
  payoutCents: number;
  taxCents: number | null;
  deliveryCents: number;
  reimbursementCents: number;
  extraMileageCents: number;
  incomeCents: number;
  grossCents: number | null;
  platformFeesCents: number | null;
  pendingPayoutCents: number | null;
  hasPending: boolean;
};

export type MoneySum = {
  trip_count: number;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number;
  reimbursement_cents: number;
  extras_cents: number;
  gross_cents: number | null;
  platform_fees_cents: number | null;
  pending_payout_cents: number;
  pending_trip_count: number;
};

export type PlatformMoneySum = {
  platform: string;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number;
  reimbursement_cents: number;
  extras_cents: number;
};

function monthOf(date: string): string {
  return date.slice(0, 7);
}

function maxString(a: string, b: string): string {
  return a > b ? a : b;
}

function inRange(date: string, start: string | undefined, end: string | undefined): boolean {
  return (start === undefined || date >= start) && (end === undefined || date < end);
}

function statementInput(row: MoneyTripRow): StatementTripInput {
  return {
    id: Number(row.id),
    platform: row.platform,
    externalTripId: row.external_trip_id,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status,
    countsAsIncome: Number(row.counts_as_income) === 1,
    incomeCents: ownerIncomeOf(row),
    reimbursementCents: reimbursementOf(row) + extrasOf(row),
    extraMileageCents: extraMileageOf(row),
    hasPending: Number(row.has_pending) === 1,
    pendingPayoutCents: row.pending_payout_cents === null ? null : Number(row.pending_payout_cents),
    passThroughCents: passThroughOf(row),
    partlyPaid: wheelbasePartlyPaid(row),
    renterDueCents: wheelbaseRenterDueCents(row),
  };
}

function paymentMonth(depositDate: string, floorMonth: string): string {
  return maxString(monthOf(depositDate), floorMonth);
}

function attributedDepositDate(depositDate: string, floorMonth: string): string {
  return depositDate < floorMonth + "-01" ? floorMonth + "-01" : depositDate;
}

function componentShares(amounts: readonly number[], total: number, taxBase: number, storedTotal: number): number[] {
  if (amounts.length === 0) return [];
  if (taxBase === storedTotal) return splitProportionally(amounts, total);
  return amounts.map((value) => {
    if (taxBase === 0) return 0;
    const exact = (value * total) / taxBase;
    return exact < 0 ? -Math.round(-exact) : Math.round(exact);
  });
}

function tripEndLine(row: MoneyTripRow): AttributedMoneyLine {
  const reimbursementCents = reimbursementOf(row) + extrasOf(row);
  const deliveryCents = Number(row.delivery_cents ?? 0);
  const payoutCents = Number(row.payout_cents);
  const taxCents =
    row.tax_cents === null || row.tax_cents === undefined
      ? null
      : passThroughTaxCents({
          payoutCents,
          taxCents: Number(row.tax_cents),
          grossCents: row.gross_cents,
          platform: row.platform,
        });
  return {
    row,
    statementDate: row.end_date ?? row.start_date,
    countsAsIncome: Number(row.counts_as_income) === 1,
    countsAsTrip: Number(row.counts_as_income) === 1,
    payoutCents,
    taxCents,
    deliveryCents,
    reimbursementCents,
    extraMileageCents: extraMileageOf(row),
    incomeCents: ownerIncomeOf(row),
    grossCents: row.gross_cents === null || row.gross_cents === undefined ? null : Number(row.gross_cents),
    platformFeesCents:
      row.platform_fees_cents === null || row.platform_fees_cents === undefined ? null : Number(row.platform_fees_cents),
    pendingPayoutCents: row.pending_payout_cents === null ? null : Number(row.pending_payout_cents),
    hasPending: Number(row.has_pending) === 1,
  };
}

function paymentLinesForTrip(
  row: MoneyTripRow,
  stored: readonly PaymentInput[],
  expanded: readonly StatementTripInput[],
  floorMonth: string
): AttributedMoneyLine[] {
  const input = statementInput(row);
  const cleaned = withoutReimbursements(input, stored);
  const ownerPayments = [...(cleaned.payments ?? [])].sort((x, y) => {
    if ((x.depositDate === null) !== (y.depositDate === null)) return x.depositDate === null ? 1 : -1;
    const dx = x.depositDate ?? "";
    const dy = y.depositDate ?? "";
    if (dx !== dy) return dx < dy ? -1 : 1;
    return x.id - y.id;
  });
  const amounts = ownerPayments.map((payment) => payment.payoutCents);
  const storedTotal = amounts.reduce((sum, value) => sum + value, 0);
  const tripPayoutCents = cleaned.trip.incomeCents + (cleaned.trip.passThroughCents ?? 0);
  const taxBase = Math.max(tripPayoutCents, storedTotal);
  const passThroughTax = passThroughTaxCents({
    payoutCents: Number(row.payout_cents),
    taxCents: row.tax_cents,
    grossCents: row.gross_cents,
    platform: row.platform,
  });
  const taxShares =
    row.tax_cents === null || row.tax_cents === undefined
      ? ownerPayments.map(() => 0)
      : componentShares(amounts, passThroughTax, taxBase, storedTotal);
  const deliveryShares = componentShares(amounts, Number(row.delivery_cents ?? 0), taxBase, storedTotal);
  const extraShares = componentShares(amounts, extrasOf(row), taxBase, storedTotal);
  const tripReimbShares = componentShares(amounts, reimbursementOf(row), taxBase, storedTotal);
  const grossShares =
    row.gross_cents === null || row.gross_cents === undefined ? null : componentShares(amounts, Number(row.gross_cents), taxBase, storedTotal);
  const feeShares =
    row.platform_fees_cents === null || row.platform_fees_cents === undefined
      ? null
      : componentShares(amounts, Number(row.platform_fees_cents), taxBase, storedTotal);
  const extraMileageShares = splitProportionally(amounts, extraMileageOf(row));
  const pendingOwner = ownerPayments.filter((payment) => payment.depositDate === null);
  const pendingReimb = stored.filter((payment) => payment.reimbursement && payment.depositDate === null);
  const lines: AttributedMoneyLine[] = [];
  for (const expandedLine of expanded) {
    const payment = (expandedLine as PaymentTripLine).payment;
    const month = monthOf(tripStatementDate(expandedLine));
    let ownerPayout = 0;
    let tax = 0;
    let delivery = 0;
    let extras = 0;
    let tripReimb = 0;
    let extraMileage = 0;
    let gross = 0;
    let fees = 0;
    let lastDate = month + "-01";
    ownerPayments.forEach((item, index) => {
      if (item.depositDate === null) return;
      if (paymentMonth(item.depositDate, floorMonth) !== month) return;
      ownerPayout += item.payoutCents;
      tax += taxShares[index] ?? 0;
      delivery += deliveryShares[index] ?? 0;
      extras += extraShares[index] ?? 0;
      tripReimb += tripReimbShares[index] ?? 0;
      extraMileage += extraMileageShares[index] ?? 0;
      if (grossShares) gross += grossShares[index] ?? 0;
      if (feeShares) fees += feeShares[index] ?? 0;
      lastDate = maxString(lastDate, attributedDepositDate(item.depositDate, floorMonth));
    });
    let reimbursementDeposits = 0;
    for (const item of stored) {
      if (!item.reimbursement || item.depositDate === null) continue;
      if (paymentMonth(item.depositDate, floorMonth) !== month) continue;
      reimbursementDeposits += item.payoutCents;
      lastDate = maxString(lastDate, attributedDepositDate(item.depositDate, floorMonth));
    }
    const reimbursementCents = Math.max(0, tripReimb) + Math.max(0, extras) + reimbursementDeposits;
    const payoutCents = ownerPayout + reimbursementDeposits;
    const taxCents = row.tax_cents === null || row.tax_cents === undefined ? null : tax;
    const incomeCents = expandedLine.incomeCents;
    const countsAsTrip = payment ? payment.countsAsTrip : true;
    lines.push({
      row,
      statementDate: expandedLine.statementDate ?? lastDate,
      countsAsIncome: Number(row.counts_as_income) === 1,
      countsAsTrip,
      payoutCents,
      taxCents,
      deliveryCents: delivery,
      reimbursementCents,
      extraMileageCents: extraMileage,
      incomeCents,
      grossCents: grossShares ? gross : null,
      platformFeesCents: feeShares ? fees : null,
      pendingPayoutCents: countsAsTrip
        ? pendingOwner.reduce((sum, item) => sum + item.payoutCents, 0) +
          pendingReimb.reduce((sum, item) => sum + item.payoutCents, 0)
        : 0,
      hasPending: countsAsTrip && pendingOwner.length + pendingReimb.length > 0,
    });
  }
  return lines;
}

export async function loadCarMoneyTrips(
  db: PortalD1,
  carId: number,
  ledgerStart: string,
  viewEnd: string | null,
  ready?: TripMoneyColumns
): Promise<MoneyTripRow[]> {
  const columns = ready ?? (await tripMoneyColumns(db));
  const end = viewEnd ?? "9999-12-31";
  const result = await db
    .prepare(
      selectReimbursement(
        `SELECT id, platform, external_trip_id, start_at, end_at, start_date, end_date, status,
                counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents,
                delivery_cents, reimbursement_cents, pending_payout_cents, has_pending
         FROM trips
         WHERE car_id = ? AND COALESCE(end_date, start_date) >= ? AND COALESCE(end_date, start_date) < ?
         ORDER BY COALESCE(end_date, start_date), id`,
        columns
      )
    )
    .bind(carId, ledgerStart, end)
    .all<MoneyTripRow>();
  return result.results;
}

export async function attributeCarMoney(
  db: PortalD1,
  rows: readonly MoneyTripRow[],
  options: { today?: string; floor: string }
): Promise<AttributedMoneyLine[]> {
  const today = options.today ?? todayEastern();
  const inputs = rows.map(statementInput);
  const payments = await paymentInputsForTrips(db, inputs);
  const expanded = expandPaymentTrips(inputs, payments, { today, floor: options.floor });
  const byId = new Map<number, StatementTripInput[]>();
  for (const line of expanded) {
    const list = byId.get(line.id) ?? [];
    list.push(line);
    byId.set(line.id, list);
  }
  const floorMonth = monthOf(maxString(WHEELBASE_PAYMENT_CUTOVER, options.floor));
  const out: AttributedMoneyLine[] = [];
  for (const row of rows) {
    const stored = payments.get(row.external_trip_id);
    const input = statementInput(row);
    if (!usesPayments(input, stored)) {
      out.push(tripEndLine(row));
      continue;
    }
    const lines = byId.get(Number(row.id)) ?? [];
    if (lines.length === 0) {
      // Pending-only: no month has deposited money yet. Keep the trip on its end date so it is not dropped.
      out.push({
        ...tripEndLine(row),
        payoutCents: 0,
        taxCents: row.tax_cents === null || row.tax_cents === undefined ? null : 0,
        deliveryCents: 0,
        reimbursementCents: 0,
        extraMileageCents: 0,
        incomeCents: 0,
        grossCents: row.gross_cents === null || row.gross_cents === undefined ? null : 0,
        platformFeesCents: row.platform_fees_cents === null || row.platform_fees_cents === undefined ? null : 0,
      });
      continue;
    }
    out.push(...paymentLinesForTrip(row, stored ?? [], lines, floorMonth));
  }
  return out;
}

export function linesInRange(
  lines: readonly AttributedMoneyLine[],
  start: string | undefined,
  end: string | undefined
): AttributedMoneyLine[] {
  return lines.filter((line) => inRange(line.statementDate, start, end));
}

export function sumMoneyLines(lines: readonly AttributedMoneyLine[]): MoneySum {
  const income = lines.filter((line) => line.countsAsIncome);
  const tripCount = income.filter((line) => line.countsAsTrip).length;
  const payoutCents = income.reduce((sum, line) => sum + line.payoutCents, 0);
  const taxKnown = income.some((line) => line.taxCents !== null);
  const taxCents = tripCount === 0 || !taxKnown ? null : income.reduce((sum, line) => sum + (line.taxCents ?? 0), 0);
  const deliveryCents = income.reduce((sum, line) => sum + line.deliveryCents, 0);
  const reimbursementCents = income.reduce((sum, line) => sum + line.reimbursementCents, 0);
  const grossKnown = income.some((line) => line.grossCents !== null);
  const feesKnown = income.some((line) => line.platformFeesCents !== null);
  return {
    trip_count: tripCount,
    payout_cents: payoutCents,
    tax_cents: taxCents,
    delivery_cents: deliveryCents,
    reimbursement_cents: reimbursementCents,
    extras_cents: 0,
    gross_cents: tripCount === 0 || !grossKnown ? null : income.reduce((sum, line) => sum + (line.grossCents ?? 0), 0),
    platform_fees_cents:
      tripCount === 0 || !feesKnown ? null : income.reduce((sum, line) => sum + (line.platformFeesCents ?? 0), 0),
    pending_payout_cents: income.reduce((sum, line) => sum + (line.hasPending ? (line.pendingPayoutCents ?? 0) : 0), 0),
    pending_trip_count: income.filter((line) => line.hasPending && line.countsAsTrip).length,
  };
}

export function sumPlatformLines(lines: readonly AttributedMoneyLine[]): PlatformMoneySum[] {
  const byPlatform = new Map<string, PlatformMoneySum>();
  for (const line of lines) {
    if (!line.countsAsIncome) continue;
    const current = byPlatform.get(line.row.platform) ?? {
      platform: line.row.platform,
      payout_cents: 0,
      tax_cents: null,
      delivery_cents: 0,
      reimbursement_cents: 0,
      extras_cents: 0,
    };
    current.payout_cents += line.payoutCents;
    current.delivery_cents += line.deliveryCents;
    current.reimbursement_cents += line.reimbursementCents;
    if (line.taxCents !== null) current.tax_cents = (current.tax_cents ?? 0) + line.taxCents;
    byPlatform.set(line.row.platform, current);
  }
  return [...byPlatform.values()].sort((a, b) => (a.platform < b.platform ? -1 : a.platform > b.platform ? 1 : 0));
}

/** Income cents of counted lines, matching the owner statement for the same window. */
export function incomeOfLines(lines: readonly AttributedMoneyLine[]): number {
  return lines.filter((line) => line.countsAsIncome).reduce((sum, line) => sum + line.incomeCents, 0);
}

export function tripIdsInRange(lines: readonly AttributedMoneyLine[], start: string, end: string): Set<number> {
  return new Set(linesInRange(lines, start, end).map((line) => Number(line.row.id)));
}
