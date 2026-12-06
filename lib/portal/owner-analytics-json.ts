/**
 * Explicit allowlist serializers for the owner analytics responses (Grok 12/6: new owner
 * endpoints use allowlists, not denylists). Every field an owner receives is named here, one by
 * one; anything a model builder adds later stays server-side until it is added here on purpose.
 * A test pins the exact key paths of each response.
 */
import type { buildOverview } from "./owner-analytics";

type Overview = ReturnType<typeof buildOverview>;

type Delta = { cents: number; percent: number | null } | null;

function deltaJson(value: Delta) {
  return value ? { cents: value.cents, percent: value.percent } : null;
}

function utilizationJson(value: Overview["kpis"]["utilization"]) {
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
      utilization: utilizationJson(model.kpis.utilization),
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

export type OwnerOverviewJson = ReturnType<typeof overviewJson>;
