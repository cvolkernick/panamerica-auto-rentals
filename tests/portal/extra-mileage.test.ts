import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StatementSheet } from "../../app/admin/statement-sheet";
import type { PortalEnv } from "../../lib/portal/env";
import { TURO_HEADERS, turoExtraMileageCents, turoMapper } from "../../lib/portal/import/turo";
import { wheelbaseExtraMileageCents, wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import { extraMileageOf, selectReimbursement, tripMoneyColumns } from "../../lib/portal/reimbursements";
import {
  EXTRA_MILEAGE_CUTOVER,
  buildStatements,
  extraMileageCarveOutApplies,
  feeBaseCents,
  feeForTrip,
  type StatementTripInput,
} from "../../lib/portal/statement";
import { expandPaymentTrips, type PaymentInput, type PaymentTripLine } from "../../lib/portal/payout-statements";
import type { CarStatementJson } from "../../lib/portal/types";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// Synthetic data only: no real owners, renters, cars, plates, VINs or booking ids.

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return '"' + value.replace(/"/g, '""') + '"';
  return value;
}

function turoCsv(rows: Record<string, string>[]): string {
  return [TURO_HEADERS.join(","), ...rows.map((row) => TURO_HEADERS.map((h) => csvEscape(row[h] ?? "")).join(","))].join("\n");
}

function turoRow(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "Reservation ID": "M100",
    Vehicle: "2022 Test Model 3 (TEST001)",
    "Vehicle name": "2022 Test Model 3",
    "Vehicle id": "10001",
    VIN: "1TSTCAR0000000001",
    "Trip start": "2026-12-01 11:00 AM",
    "Trip end": "2026-12-04 03:30 PM",
    "Trip status": "Completed",
    "Trip price": "$400.00",
    "Excess distance": "$50.00",
    "Total earnings": "$500.00",
    ...overrides,
  };
}

async function importCommit(env: PortalEnv, csv: string) {
  const form = new FormData();
  form.set("platform", "turo");
  form.set("file", csvFile("trip_earnings_export.csv", csv));
  const up = await uploadImport(env, form);
  assert.equal(up.status, 201);
  const id = (up.data as unknown as { import: { id: number } }).import.id;
  assert.equal((await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit")).status, 200);
}

async function wheelbaseCommit(env: PortalEnv, reservations: string, transactions: string) {
  const form = new FormData();
  form.set("platform", "wheelbase");
  form.set("reservations", csvFile("booking-export.csv", reservations));
  form.set("transactions", csvFile("transactions-export.csv", transactions));
  const up = await uploadImport(env, form);
  assert.equal(up.status, 201, up.text);
  const id = (up.data as unknown as { import: { id: number } }).import.id;
  assert.equal((await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit")).status, 200);
}

async function setup() {
  const env = devEnv(PANAMERICA);
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1, year: 2022, make: "Testmake", model: "Testmodel", color: "White", licensePlate: "TEST001", vin: "1TSTCAR0000000001",
  });
  return { env, carId: (created.data?.car as { id: number }).id };
}

async function extraOf(env: PortalEnv, externalId: string): Promise<number | null> {
  const row = await requireDb(env)
    .prepare("SELECT extra_mileage_cents FROM trips WHERE external_trip_id = ?")
    .bind(externalId)
    .first<{ extra_mileage_cents: number | null }>();
  return row ? row.extra_mileage_cents : null;
}

function trip(overrides: Partial<StatementTripInput> & { startDate: string }): StatementTripInput {
  return {
    id: 1,
    platform: "turo",
    externalTripId: "T1",
    endDate: overrides.startDate,
    status: "Completed",
    countsAsIncome: true,
    incomeCents: 0,
    hasPending: false,
    pendingPayoutCents: null,
    ...overrides,
  };
}

describe("0041 migration", () => {
  test("is additive: nullable columns only, with a rollback note", () => {
    const sql = loadMigrationSql("0041_trip_extra_mileage.sql");
    assert.match(sql, /ALTER TABLE trips ADD COLUMN extra_mileage_cents INTEGER;/);
    assert.match(sql, /ALTER TABLE trip_import_rows ADD COLUMN extra_mileage_cents INTEGER;/);
    assert.match(sql, /Rollback/);
    const statements = sql.split("\n").filter((line) => !line.startsWith("--")).join("\n");
    assert.doesNotMatch(statements, /DROP|DELETE|UPDATE|INSERT/i);
  });

  test("tripMoneyColumns reports 0041 after the migration; extra mileage reads as 0 before it", async () => {
    assert.equal(await tripMoneyColumns(createMemoryD1({ through: "0035" })), "0035");
    assert.equal(await tripMoneyColumns(createMemoryD1()), "0041");
    assert.equal(extraMileageOf({}), 0);
    const row = "SELECT t.payout_cents, t.reimbursement_cents FROM trips t";
    assert.equal(
      selectReimbursement(row, "0041"),
      "SELECT t.payout_cents, t.reimbursement_cents, t.extras_cents, t.extra_mileage_cents FROM trips t"
    );
  });
});

describe("Turo Excess distance import", () => {
  test("parses Excess distance; blank is 0; negative is 0; unreadable is unknown; payout stays Total earnings", () => {
    assert.equal(turoExtraMileageCents({ "Excess distance": "$50.00" }), 5000);
    assert.equal(turoExtraMileageCents({ "Excess distance": "" }), 0);
    assert.equal(turoExtraMileageCents({}), 0);
    assert.equal(turoExtraMileageCents({ "Excess distance": "-$5.00" }), 0);
    assert.equal(turoExtraMileageCents({ "Excess distance": "abc" }), null);
    const csv = turoCsv([turoRow()]);
    const parsed = turoMapper.parse({ file: { filename: "t.csv", text: csv, bytes: csv.length } });
    if (!parsed.ok) assert.fail(parsed.error);
    assert.equal(parsed.value.trips[0].extraMileageCents, 5000);
    assert.equal(parsed.value.trips[0].payoutCents, 50000);
  });

  test("import saves extra mileage, re-import updates it, unreadable keeps the stored value", async () => {
    const { env } = await setup();
    await importCommit(env, turoCsv([turoRow({ "Excess distance": "$25.00" })]));
    assert.equal(await extraOf(env, "M100"), 2500);
    await importCommit(env, turoCsv([turoRow()]));
    assert.equal(await extraOf(env, "M100"), 5000);
    await importCommit(env, turoCsv([turoRow({ "Excess distance": "abc" })]));
    assert.equal(await extraOf(env, "M100"), 5000);
    const n = await requireDb(env).prepare("SELECT COUNT(*) AS n FROM trips").bind().first<{ n: number }>();
    assert.equal(Number(n?.n), 1);
  });
});

describe("Wheelbase Mileage Fee import", () => {
  test("parses Mileage Fee with the same blank / negative / unreadable convention", () => {
    assert.equal(wheelbaseExtraMileageCents({ "Mileage Fee": "$40.00" }), 4000);
    assert.equal(wheelbaseExtraMileageCents({ "Mileage Fee": "" }), 0);
    assert.equal(wheelbaseExtraMileageCents({ "Mileage Fee": "-$3.00" }), 0);
    assert.equal(wheelbaseExtraMileageCents({ "Mileage Fee": "nope" }), null);
    assert.equal(wheelbaseExtraMileageCents({}), null, "absent column keeps the stored value");
    const reservations = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal,Mileage Fee,Sales Tax",
      "WBM1,Returned,TEST001,2026-12-01,2026-12-04,36000,36000,$200.00,$40.00,$10.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-01,2026-12-03,#WBM1,Full Reservation Charge,$210.00,$6.00,$0.00,$204.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "b.csv", text: reservations, bytes: reservations.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) assert.fail(parsed.error);
    assert.equal(parsed.value.trips[0].extraMileageCents, 4000);
    assert.equal(parsed.value.trips[0].payoutCents, 20400);
    assert.equal(parsed.value.trips[0].taxCents, 1000);
  });

  test("Wheelbase commit stores Mileage Fee and a re-import updates it", async () => {
    const { env } = await setup();
    const reservations = (fee: string) =>
      [
        "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal,Mileage Fee,Sales Tax",
        `WBM1,Returned,TEST001,2026-12-01,2026-12-04,36000,36000,$200.00,${fee},$10.00`,
      ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-01,2026-12-03,#WBM1,Full Reservation Charge,$210.00,$6.00,$0.00,$204.00,$0.00",
    ].join("\n");
    await wheelbaseCommit(env, reservations("$40.00"), transactions);
    assert.equal(await extraOf(env, "WBM1"), 4000);
    await wheelbaseCommit(env, reservations("$15.00"), transactions);
    assert.equal(await extraOf(env, "WBM1"), 1500);
  });
});

describe("2027-01-01 extra mileage carve-out math", () => {
  test("before the cutover extra mileage stays in the fee base and statements do not shift", () => {
    const before = trip({
      startDate: "2026-12-01",
      endDate: "2026-12-04",
      incomeCents: 50000,
      extraMileageCents: 5000,
    });
    assert.equal(EXTRA_MILEAGE_CUTOVER, "2027-01-01");
    assert.equal(extraMileageCarveOutApplies(before), false);
    assert.equal(feeBaseCents(before), 50000);
    const fee = feeForTrip(before);
    assert.equal(fee.feeCents, 10000, "3 days at 20% of the full $500 income");
    const [dec] = buildStatements({
      trips: [before],
      expenses: [],
      payouts: [],
      lastMonth: "2026-12",
      currentMonth: "2026-12",
    });
    assert.equal(dec.incomeCents, 50000);
    assert.equal(dec.extraMileageCents, 0);
    assert.equal(dec.managementFeeCents, 10000);
    assert.equal(dec.closingBalanceCents, 40000);
  });

  test("on or after 2027-01-01 extra mileage is 100% owner income and excluded from the fee base", () => {
    const after = trip({
      startDate: "2027-01-02",
      endDate: "2027-01-05",
      incomeCents: 50000,
      extraMileageCents: 5000,
    });
    assert.equal(extraMileageCarveOutApplies(after), true);
    assert.equal(feeBaseCents(after), 45000);
    const fee = feeForTrip(after);
    assert.equal(fee.feeCents, 9000, "3 days at 20% of $450 rental income");
    const [jan] = buildStatements({
      trips: [after],
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
    });
    assert.equal(jan.incomeCents, 50000, "owner income still includes extra mileage");
    assert.equal(jan.extraMileageCents, 5000);
    assert.equal(jan.managementFeeCents, 9000);
    assert.equal(jan.closingBalanceCents, 41000, "opening + rental + extra mileage - fee - expenses");
  });

  test("a fee base never goes negative when extra mileage exceeds counted income", () => {
    const over = trip({
      startDate: "2027-01-02",
      endDate: "2027-01-03",
      incomeCents: 3000,
      extraMileageCents: 5000,
    });
    assert.equal(feeBaseCents(over), 0);
    assert.equal(feeForTrip(over).feeCents, 0);
    const [jan] = buildStatements({
      trips: [over],
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
    });
    assert.equal(jan.incomeCents, 3000);
    assert.equal(jan.extraMileageCents, 3000);
    assert.equal(jan.managementFeeCents, 0);
    assert.equal(jan.closingBalanceCents, 3000);
  });
});

describe("Wheelbase payment-level extra mileage", () => {
  test("tax and payment splits stay intact; post-cutover fees exclude each payment's extra-mileage share", () => {
    const booking: StatementTripInput = {
      id: 1,
      platform: "wheelbase",
      externalTripId: "94000901",
      startDate: "2027-01-02",
      endDate: "2027-01-05",
      status: "Returned",
      countsAsIncome: true,
      incomeCents: 19000,
      extraMileageCents: 5000,
      passThroughCents: 1000,
      hasPending: false,
      pendingPayoutCents: 0,
    };
    const payments = new Map<string, PaymentInput[]>([
      [
        "94000901",
        [
          { id: 1, depositDate: "2027-01-03", txnDate: "2027-01-02", payoutCents: 12000, tripDays: 3 },
          { id: 2, depositDate: "2027-01-04", txnDate: "2027-01-03", payoutCents: 8000, tripDays: 3 },
        ],
      ],
    ]);
    const lines = expandPaymentTrips([booking], payments, { today: "2027-01-10" }) as PaymentTripLine[];
    assert.equal(lines.length, 1);
    assert.equal(lines[0].incomeCents, 19000);
    assert.equal(lines[0].extraMileageCents, 5000);
    // Tax 10.00 split 6.00 / 4.00; extra 50.00 split 30.00 / 20.00. Fee base 190.00 - 50.00 = 140.00 at 20% = 28.00.
    assert.equal(lines[0].feeCentsOverride, 2800);
    const statements = buildStatements({
      trips: lines,
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
    });
    assert.equal(statements[0].incomeCents, 19000);
    assert.equal(statements[0].extraMileageCents, 5000);
    assert.equal(statements[0].managementFeeCents, 2800);
    assert.equal(statements[0].closingBalanceCents, 16200);
  });

  test("a 2026 payment keeps extra mileage in the fee base even when a later payment is in 2027", () => {
    const booking: StatementTripInput = {
      id: 1,
      platform: "wheelbase",
      externalTripId: "94000902",
      startDate: "2026-12-28",
      endDate: "2027-01-04",
      status: "Returned",
      countsAsIncome: true,
      incomeCents: 19000,
      extraMileageCents: 5000,
      passThroughCents: 1000,
      hasPending: false,
      pendingPayoutCents: 0,
    };
    const payments = new Map<string, PaymentInput[]>([
      [
        "94000902",
        [
          { id: 1, depositDate: "2026-12-30", txnDate: "2026-12-28", payoutCents: 12000, tripDays: 7 },
          { id: 2, depositDate: "2027-01-03", txnDate: "2027-01-02", payoutCents: 8000, tripDays: 7 },
        ],
      ],
    ]);
    const lines = expandPaymentTrips([booking], payments, { today: "2027-01-10" }) as PaymentTripLine[];
    const byDate = Object.fromEntries(lines.map((line) => [line.statementDate, line]));
    // Dec payment: income 114.00, extra share 30.00 stays in the fee base. 7 days = 15%. Fee 17.10.
    assert.equal(byDate["2026-12-30"].incomeCents, 11400);
    assert.equal(byDate["2026-12-30"].feeCentsOverride, 1710);
    // Jan payment: income 76.00, extra share 20.00 leaves the fee base. Fee base 56.00 at 15% = 8.40.
    assert.equal(byDate["2027-01-03"].incomeCents, 7600);
    assert.equal(byDate["2027-01-03"].feeCentsOverride, 840);
  });
});

describe("statement, fleet and earnings views", () => {
  test("a pre-2027 Turo statement keeps extra mileage inside rental income and the fee", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    const s = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-12`)).data as CarStatementJson;
    assert.equal(s.statement.incomeCents, 50000);
    assert.equal(s.statement.extraMileageCents, 0);
    assert.equal(s.statement.managementFeeCents, 10000);
    const html = renderToStaticMarkup(createElement(StatementSheet, { data: s, variant: "paper" }));
    assert.match(html, /Car running net/);
    assert.doesNotMatch(html, /Extra mileage \(100% to owner, no management fee\)/);
    assert.doesNotMatch(html, /payout/i);
  });

  test("a 2027 statement shows extra mileage as its own line and drops it from the fee", async () => {
    const { env, carId } = await setup();
    await importCommit(
      env,
      turoCsv([
        turoRow({
          "Reservation ID": "M200",
          "Trip start": "2027-01-02 11:00 AM",
          "Trip end": "2027-01-05 03:30 PM",
        }),
      ])
    );
    const payload = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2027-01`)).data as CarStatementJson;
    assert.equal(payload.statement.incomeCents, 50000);
    assert.equal(payload.statement.extraMileageCents, 5000);
    assert.equal(payload.statement.managementFeeCents, 9000);
    assert.equal(payload.statement.closingBalanceCents, 41000);
    const html = renderToStaticMarkup(createElement(StatementSheet, { data: payload, variant: "paper" }));
    assert.match(html, /Extra mileage \(100% to owner, no management fee\)/);
    assert.match(html, /\$50\.00/);
    assert.match(html, /Car running net/);
    assert.doesNotMatch(html, /payout/i);
    const owner = (await call(env, "GET", `/api/portal/cars/${carId}/statement?month=2027-01`)).data as CarStatementJson;
    assert.equal(owner.statement.extraMileageCents, 5000);
    const fleet = (await call(env, "GET", "/api/portal/admin/owners/1/fleet-statement?month=2027-01")).data as {
      totals: { extraMileageCents: number; grossCents: number; panamericaShareCents: number };
    };
    assert.equal(fleet.totals.extraMileageCents, 5000);
    assert.equal(fleet.totals.grossCents, 50000);
    assert.equal(fleet.totals.panamericaShareCents, 9000);
    const report = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2027-01`)).data as {
      trips: { extraMileageCents: number }[];
    };
    assert.equal(report.trips[0].extraMileageCents, 5000);
  });
});
