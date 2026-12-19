/**
 * Fleet summary: one owner's cars added together for a month, plus the owner's payouts.
 *
 * Pure functions, integer cents. No new money math: every per-car figure is read straight
 * from that car's own monthly statement (statement.ts), and the fleet row is a plain sum.
 *
 * Payouts are made once per owner on the net of all their cars (Chris, 2026-12-02), so
 * payout lines live only here and never on a per-car statement.
 *
 *   car net (month)      = income - expenses - management fee      (per car, from its statement)
 *   car net to date      = that car's running net through the month (its statement closing balance,
 *                          built without payouts)
 *   fleet net to date    = sum of car net to date
 *   balance after payouts = fleet net to date - payouts with period month <= selected month
 *                          + owner repayments received on or before the month's end (car history 0022:
 *                          the only way a negative balance clears; no waivers)
 *   amount due           = max(0, balance after payouts)
 */
import type { MonthStatement } from "./statement";

export type FleetCarInput = {
  car: { id: number; year: number; make: string; model: string; licensePlate: string };
  /** The car's own statement for the month, built without payouts. */
  statement: Pick<
    MonthStatement,
    "incomeCents" | "extraMileageCents" | "expenseCents" | "managementFeeCents" | "closingBalanceCents" | "open"
  >;
};

export type FleetPayoutInput = {
  id: number;
  periodMonth: string;
  paidDate: string;
  amountCents: number;
  note: string | null;
};

/** An owner repayment (owner_repayments, 0022): positive received, negative = reversal of an earlier one. */
export type FleetRepaymentInput = {
  id: number;
  receivedDate: string;
  amountCents: number;
};

export type FleetCarRow = {
  carId: number;
  year: number;
  make: string;
  model: string;
  licensePlate: string;
  grossCents: number;
  extraMileageCents: number;
  expenseCents: number;
  /** Panamerica management fee. */
  panamericaShareCents: number;
  /** gross - expenses - Panamerica share, for the month. */
  ownerNetCents: number;
  /** The car's running net through the month, before any payout. */
  netToDateCents: number;
};

export type FleetTotals = {
  grossCents: number;
  extraMileageCents: number;
  expenseCents: number;
  panamericaShareCents: number;
  ownerNetCents: number;
  netToDateCents: number;
};

export type FleetSummary = {
  month: string;
  open: boolean;
  cars: FleetCarRow[];
  totals: FleetTotals;
  payouts: {
    /** Payouts for this month, newest paid date last. */
    thisMonth: FleetPayoutInput[];
    thisMonthCents: number;
    /** Every payout with a period month on or before the selected month. */
    throughMonthCents: number;
  };
  /** Owner repayments received through the month (present when the caller passes repayments). */
  repayments?: { throughMonthCents: number; thisMonthCents: number };
  /** netToDate - payouts through the month + repayments through the month. Negative = the owner owes. */
  balanceCents: number;
  /** max(0, balance): the one amount owed to the owner for all cars. */
  amountDueCents: number;
};

export function summarizeFleet(input: {
  month: string;
  cars: FleetCarInput[];
  payouts: FleetPayoutInput[];
  repayments?: FleetRepaymentInput[];
}): FleetSummary {
  const rows: FleetCarRow[] = input.cars.map(({ car, statement }) => ({
    carId: car.id,
    year: car.year,
    make: car.make,
    model: car.model,
    licensePlate: car.licensePlate,
    grossCents: statement.incomeCents,
    extraMileageCents: statement.extraMileageCents ?? 0,
    expenseCents: statement.expenseCents,
    panamericaShareCents: statement.managementFeeCents,
    ownerNetCents: statement.incomeCents - statement.expenseCents - statement.managementFeeCents,
    netToDateCents: statement.closingBalanceCents,
  }));
  const totals: FleetTotals = rows.reduce(
    (sum, row) => ({
      grossCents: sum.grossCents + row.grossCents,
      extraMileageCents: sum.extraMileageCents + row.extraMileageCents,
      expenseCents: sum.expenseCents + row.expenseCents,
      panamericaShareCents: sum.panamericaShareCents + row.panamericaShareCents,
      ownerNetCents: sum.ownerNetCents + row.ownerNetCents,
      netToDateCents: sum.netToDateCents + row.netToDateCents,
    }),
    { grossCents: 0, extraMileageCents: 0, expenseCents: 0, panamericaShareCents: 0, ownerNetCents: 0, netToDateCents: 0 }
  );
  const through = input.payouts.filter((payout) => payout.periodMonth <= input.month);
  const thisMonth = input.payouts
    .filter((payout) => payout.periodMonth === input.month)
    .sort((a, b) => (a.paidDate === b.paidDate ? a.id - b.id : a.paidDate < b.paidDate ? -1 : 1));
  const throughMonthCents = through.reduce((sum, payout) => sum + payout.amountCents, 0);
  const repaid = input.repayments?.filter((row) => row.receivedDate.slice(0, 7) <= input.month) ?? [];
  const repaidCents = repaid.reduce((sum, row) => sum + row.amountCents, 0);
  const balanceCents = totals.netToDateCents - throughMonthCents + repaidCents;
  return {
    month: input.month,
    open: input.cars.some(({ statement }) => statement.open),
    cars: rows,
    totals,
    payouts: {
      thisMonth,
      thisMonthCents: thisMonth.reduce((sum, payout) => sum + payout.amountCents, 0),
      throughMonthCents,
    },
    ...(input.repayments
      ? {
          repayments: {
            throughMonthCents: repaidCents,
            thisMonthCents: repaid
              .filter((row) => row.receivedDate.slice(0, 7) === input.month)
              .reduce((sum, row) => sum + row.amountCents, 0),
          },
        }
      : {}),
    balanceCents,
    amountDueCents: Math.max(0, balanceCents),
  };
}
