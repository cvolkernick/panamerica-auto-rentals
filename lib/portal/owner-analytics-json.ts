import type { CarInsurance } from "./car-insurance";
/**
 * Explicit allowlist serializers for the owner analytics responses (Grok 12/6: new owner
 * endpoints use allowlists, not denylists). Every field an owner receives is named here, one by
 * one; anything a model builder adds later stays server-side until it is added here on purpose.
 * A test pins the exact key paths of each response.
 */
import type { buildEarnings, buildExpenses, buildOverview, buildUtilization, buildVehicleDetail } from "./owner-analytics";

type Overview = ReturnType<typeof buildOverview>;

type Delta = { cents: number; percent: number | null } | null;

function deltaJson(value: Delta) {
  return value ? { cents: value.cents, percent: value.percent } : null;
}

function utilizationSummaryJson(value: Overview["kpis"]["utilization"]) {
  return {
    bookedDays: value.bookedDays,
    availableDays: value.availableDays,
    ratio: value.ratio,
    percentLabel: value.percentLabel,
  };
}

export function overviewJson(model: Overview) {
  return {
    month: model.month,
    currentMonth: model.currentMonth,
    open: model.open,
    months: [...model.months],
    hasCars: model.hasCars,
    kpis: {
      revenueCents: model.kpis.revenueCents,
      loggedExpenseCents: model.kpis.loggedExpenseCents,
      feeCents: model.kpis.feeCents,
      expensesInclFeeCents: model.kpis.expensesInclFeeCents,
      ownerNetCents: model.kpis.ownerNetCents,
      trips: model.kpis.trips,
      utilization: utilizationSummaryJson(model.kpis.utilization),
      adrCents: model.kpis.adrCents,
    },
    previous: model.previous
      ? {
          month: model.previous.month,
          revenueDelta: deltaJson(model.previous.revenueDelta),
          expensesDelta: deltaJson(model.previous.expensesDelta),
          loggedExpenseDelta: deltaJson(model.previous.loggedExpenseDelta),
          feeDelta: deltaJson(model.previous.feeDelta),
          ownerNetDelta: deltaJson(model.previous.ownerNetDelta),
          utilizationPointsDelta: model.previous.utilizationPointsDelta,
          tripsDelta: model.previous.tripsDelta,
        }
      : null,
    series: model.series.map((point) => ({
      month: point.month,
      open: point.open,
      revenueCents: point.revenueCents,
      expensesInclFeeCents: point.expensesInclFeeCents,
      ownerNetCents: point.ownerNetCents,
    })),
    snapshot: {
      grossCents: model.snapshot.grossCents,
      loggedExpenseCents: model.snapshot.loggedExpenseCents,
      feeCents: model.snapshot.feeCents,
      ownerNetCents: model.snapshot.ownerNetCents,
      adrCents: model.snapshot.adrCents,
      payout: {
        status: model.snapshot.payout.status,
        paidCents: model.snapshot.payout.paidCents,
        lastPaidDate: model.snapshot.payout.lastPaidDate,
        amountDueCents: model.snapshot.payout.amountDueCents,
      },
    },
    vehicles: model.vehicles.map((row) => ({
      carId: row.carId,
      year: row.year,
      make: row.make,
      model: row.model,
      licensePlate: row.licensePlate,
      trips: row.trips,
      bookedDays: row.bookedDays,
      availableDays: row.availableDays,
      utilizationPercentLabel: row.utilizationPercentLabel,
      adrCents: row.adrCents,
      revenueCents: row.revenueCents,
      loggedExpenseCents: row.loggedExpenseCents,
      feeCents: row.feeCents,
      ownerNetCents: row.ownerNetCents,
    })),
  };
}

export type OwnerOverviewJson = WithVehiclesInsurance<ReturnType<typeof overviewJson>>;
/** 0047 insurance (FE-181) added by the analytics routes to each car the owner sees. */
type WithVehiclesInsurance<T extends { vehicles: object[] }> = Omit<T, "vehicles"> & {
  vehicles: (T["vehicles"][number] & CarInsurance)[];
};


// ---------------------------------------------------------------------------------------------
// Earnings, expenses, utilization, vehicle detail (owner portal v1). Same rule: every field is
// named here; nothing passes through by spread.
// ---------------------------------------------------------------------------------------------

type Earnings = ReturnType<typeof buildEarnings>;
type Expenses = ReturnType<typeof buildExpenses>;
type Utilization = ReturnType<typeof buildUtilization>;
type VehicleDetail = NonNullable<ReturnType<typeof buildVehicleDetail>>;

type HeaderIn = { month: string; currentMonth: string; open: boolean; months: readonly string[]; hasCars: boolean };
function headerJson(model: HeaderIn) {
  return {
    month: model.month,
    currentMonth: model.currentMonth,
    open: model.open,
    months: [...model.months],
    hasCars: model.hasCars,
  };
}

type CarLabelIn = { carId: number; year: number; make: string; model: string; licensePlate: string; color: string };
function carJson(car: CarLabelIn) {
  return { carId: car.carId, year: car.year, make: car.make, model: car.model, licensePlate: car.licensePlate };
}

type MixIn = { key: string; label: string; incomeCents: number; percent: number | null };
function mixJson(entry: MixIn) {
  return { key: entry.key, label: entry.label, incomeCents: entry.incomeCents, percent: entry.percent };
}

type PayoutIn = Overview["snapshot"]["payout"];
function payoutJson(payout: PayoutIn) {
  return {
    status: payout.status,
    paidCents: payout.paidCents,
    lastPaidDate: payout.lastPaidDate,
    amountDueCents: payout.amountDueCents,
  };
}

type ExpenseItemIn = Expenses["items"][number];
function expenseItemJson(item: ExpenseItemIn) {
  return {
    kind: item.kind,
    id: item.id,
    date: item.date,
    bucket: item.bucket,
    categoryLabel: item.categoryLabel,
    description: item.description,
    vehicle: carJson(item.vehicle),
    amountCents: item.amountCents,
    receipt: item.receipt ? { id: item.receipt.id, name: item.receipt.name } : null,
  };
}

type DayIn = { date: string; state: string };
function dayJson(day: DayIn) {
  return { date: day.date, state: day.state };
}

export function earningsJson(model: Earnings) {
  return {
    ...headerJson(model),
    kpis: {
      revenueCents: model.kpis.revenueCents,
      expensesInclFeeCents: model.kpis.expensesInclFeeCents,
      ownerNetCents: model.kpis.ownerNetCents,
      ownerNetPerBookedDayCents: model.kpis.ownerNetPerBookedDayCents,
      directIncomeCents: model.kpis.directIncomeCents,
      directPercent: model.kpis.directPercent,
    },
    previous: model.previous
      ? {
          month: model.previous.month,
          revenueDelta: deltaJson(model.previous.revenueDelta),
          expensesDelta: deltaJson(model.previous.expensesDelta),
          ownerNetDelta: deltaJson(model.previous.ownerNetDelta),
        }
      : null,
    statement: {
      grossCents: model.statement.grossCents,
      extraMileageCents: model.statement.extraMileageCents,
      loggedExpenseCents: model.statement.loggedExpenseCents,
      feeCents: model.statement.feeCents,
      expensesInclFeeCents: model.statement.expensesInclFeeCents,
      ownerNetCents: model.statement.ownerNetCents,
      payout: payoutJson(model.statement.payout),
    },
    platformMix: model.platformMix.map(mixJson),
    vehicles: model.vehicles.map((row) => ({
      ...carJson(row),
      trips: row.trips,
      bookedDays: row.bookedDays,
      adrCents: row.adrCents,
      revenueCents: row.revenueCents,
      loggedExpenseCents: row.loggedExpenseCents,
      feeCents: row.feeCents,
      ownerNetCents: row.ownerNetCents,
    })),
    totals: {
      trips: model.totals.trips,
      bookedDays: model.totals.bookedDays,
      adrCents: model.totals.adrCents,
      revenueCents: model.totals.revenueCents,
      loggedExpenseCents: model.totals.loggedExpenseCents,
      feeCents: model.totals.feeCents,
      ownerNetCents: model.totals.ownerNetCents,
    },
  };
}

export function expensesJson(model: Expenses) {
  return {
    ...headerJson(model),
    totals: {
      totalCents: model.totals.totalCents,
      loggedCents: model.totals.loggedCents,
      feeCents: model.totals.feeCents,
      lineCount: model.totals.lineCount,
      loggedLineCount: model.totals.loggedLineCount,
      receiptsOnFile: model.totals.receiptsOnFile,
      receiptsOf: model.totals.receiptsOf,
      operatingCents: model.totals.operatingCents,
    },
    categories: model.categories.map((c) => ({ key: c.key, label: c.label, cents: c.cents, percent: c.percent })),
    includes: model.includes.map((c) => ({ key: c.key, label: c.label, cents: c.cents })),
    items: model.items.map(expenseItemJson),
  };
}

/** Service days stay out of v1 (car_blocks on hold, Chris 12/6 #7), so no serviceDays field is sent. */
export function utilizationJson(model: Utilization) {
  return {
    ...headerJson(model),
    today: model.today,
    window: model.window ? { start: model.window.start, end: model.window.end } : null,
    leadingPad: model.leadingPad,
    kpis: {
      utilization: utilizationSummaryJson(model.kpis.utilization),
      adrCents: model.kpis.adrCents,
      bestUtilized: model.kpis.bestUtilized
        ? {
            ...carJson(model.kpis.bestUtilized),
            bookedDays: model.kpis.bestUtilized.bookedDays,
            availableDays: model.kpis.bestUtilized.availableDays,
            percentLabel: model.kpis.bestUtilized.percentLabel,
          }
        : null,
      idleDays: model.kpis.idleDays,
    },
    vehicles: model.vehicles.map((row) => ({
      ...carJson(row),
      bookedDays: row.bookedDays,
      availableDays: row.availableDays,
      percentLabel: row.percentLabel,
      ratio: row.ratio,
      adrCents: row.adrCents,
      idleDays: row.idleDays,
    })),
    heatmap: model.heatmap.map((row) => ({ carId: row.carId, days: row.days.map(dayJson) })),
  };
}


export function vehicleDetailJson(model: VehicleDetail) {
  return {
    ...headerJson(model),
    today: model.today,
    car: { ...carJson(model.car), color: model.car.color },
    kpis: {
      revenueCents: model.kpis.revenueCents,
      trips: model.kpis.trips,
      loggedExpenseCents: model.kpis.loggedExpenseCents,
      feeCents: model.kpis.feeCents,
      expensesInclFeeCents: model.kpis.expensesInclFeeCents,
      ownerNetCents: model.kpis.ownerNetCents,
      rank: model.kpis.rank ? { position: model.kpis.rank.position, of: model.kpis.rank.of } : null,
      utilization: utilizationSummaryJson(model.kpis.utilization),
      adrCents: model.kpis.adrCents,
      revenueDelta: deltaJson(model.kpis.revenueDelta),
    },
    platformMix: model.platformMix.map(mixJson),
    calendar: { leadingPad: model.calendar.leadingPad, days: model.calendar.days.map(dayJson) },
    statement: {
      grossCents: model.statement.grossCents,
      extraMileageCents: model.statement.extraMileageCents,
      grossByPlatform: model.statement.grossByPlatform.map((g) => ({ key: g.key, label: g.label, incomeCents: g.incomeCents })),
      loggedExpenseCents: model.statement.loggedExpenseCents,
      feeCents: model.statement.feeCents,
      ownerNetCents: model.statement.ownerNetCents,
    },
    upcoming: model.upcoming.map((u) => ({
      startDate: u.startDate,
      endDate: u.endDate,
      platform: u.platform,
      reservationId: u.reservationId,
    })),
    trips: model.trips.map((t) => ({
      startDate: t.startDate,
      endDate: t.endDate,
      days: t.days,
      platform: t.platform,
      reservationId: t.reservationId,
      revenueCents: t.revenueCents,
      extraMileageCents: t.extraMileageCents,
      status: t.status,
    })),
    expenses: {
      lineCount: model.expenses.lineCount,
      receiptsOnFile: model.expenses.receiptsOnFile,
      receiptsOf: model.expenses.receiptsOf,
      items: model.expenses.items.map(expenseItemJson),
    },
  };
}

export type OwnerEarningsJson = WithVehiclesInsurance<ReturnType<typeof earningsJson>>;
export type OwnerExpensesJson = ReturnType<typeof expensesJson>;
export type OwnerUtilizationJson = WithVehiclesInsurance<ReturnType<typeof utilizationJson>>;
type VehicleDetailBase = ReturnType<typeof vehicleDetailJson>;
export type OwnerVehicleDetailJson = Omit<VehicleDetailBase, "car"> & { car: VehicleDetailBase["car"] & CarInsurance };
