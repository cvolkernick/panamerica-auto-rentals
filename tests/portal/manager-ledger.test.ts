/**
 * Manager ledger: one owed balance (share + approved reimbursements - payouts),
 * carried month to month. Synthetic amounts and names only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { currentMonthEastern, todayEastern } from "../../lib/portal/ledger";
import { DEFAULT_LEDGER_START_DATE } from "../../lib/portal/ledger-start";
import {
  balanceThrough,
  buildManagerBalances,
  earningsForMonth,
  parseManagerPayout,
  parseManagerReimbursement,
  shareMathLine,
  shareRatesCoveringMonth,
} from "../../lib/portal/manager-ledger";
import { managerLedgerHref, managerPathTarget } from "../../lib/portal/manager-path";
import { buildManagerAccrual, managerShareCents } from "../../lib/portal/managers";
import type { StatementTripInput } from "../../lib/portal/statement";
import { loadMigrationSql } from "./memory-d1";
import { call, DEALER, devEnv, PANAMERICA, requireDb } from "./support";

function nextDay(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function trip(overrides: Partial<StatementTripInput> & { id: number; startDate: string }): StatementTripInput {
  return {
    platform: "turo",
    externalTripId: `T${overrides.id}`,
    endDate: overrides.startDate,
    status: "Completed",
    countsAsIncome: true,
    incomeCents: 0,
    hasPending: false,
    pendingPayoutCents: null,
    ...overrides,
  };
}

async function seedCar(env: PortalEnv, plate: string, vin: string): Promise<number> {
  const result = await requireDb(env)
    .prepare(
      `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (1, 2024, 'Testmake', 'Testmodel', 'White', ?, ?)`
    )
    .bind(plate, vin)
    .run();
  return Number(result.meta.last_row_id);
}

async function seedTrip(
  env: PortalEnv,
  carId: number,
  externalId: string,
  startDate: string,
  endDate: string,
  payoutCents: number,
  countsAsIncome = 1
) {
  await requireDb(env)
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
       VALUES (?, 'turo', ?, ?, ?, 'Completed', ?, ?)`
    )
    .bind(carId, externalId, startDate, endDate, countsAsIncome, payoutCents)
    .run();
}

async function addManager(env: PortalEnv, name: string, email: string, shareBps = 2500): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/managers", {
    name,
    email,
    shareBps,
    effectiveFrom: "2026-11-01",
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.manager as { id: number }).id;
}

describe("migration 0012: manager payouts and reimbursements", () => {
  test("adds two tables only, with no changes to existing tables and no data", () => {
    const sql = loadMigrationSql("0012_manager_ledger.sql");
    assert.match(sql, /CREATE TABLE manager_payouts/);
    assert.match(sql, /CREATE TABLE manager_reimbursements/);
    assert.match(sql, /manager_id INTEGER NOT NULL/);
    assert.match(sql, /amount_cents INTEGER NOT NULL CHECK \(amount_cents > 0\)/);
    assert.match(sql, /plate TEXT CHECK \(plate IS NULL OR \(length\(plate\) BETWEEN 1 AND 12\)\)/);
    assert.match(sql, /status TEXT NOT NULL DEFAULT 'approved' CHECK \(status IN \('pending', 'approved', 'declined'\)\)/);
    assert.match(sql, /REFERENCES managers \(id\) ON DELETE RESTRICT/);
    assert.match(sql, /REFERENCES owners \(id\) ON DELETE RESTRICT/);
    assert.match(sql, /idx_manager_payouts_manager_date/);
    assert.match(sql, /idx_manager_reimbursements_manager_date/);
    const statements = sql.replace(/--.*$/gm, "");
    assert.doesNotMatch(statements, /\bALTER\s+TABLE\b/i);
    assert.doesNotMatch(statements, /\bINSERT\s+INTO\b/i);
    assert.doesNotMatch(statements, /\bUPDATE\b/i);
    assert.doesNotMatch(statements, /\bDROP\b/i);
    assert.doesNotMatch(statements, /managers\s+ADD\s+COLUMN/i);
  });

  test("pending status is allowed for a later approval queue, and a manager with a payout cannot be deleted", async () => {
    const env = devEnv(PANAMERICA);
    const managerId = await addManager(env, "Ada Ledger", "ada.ledger@example.com");
    await requireDb(env)
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, plate, date, amount_cents, description, status, created_by)
         VALUES (?, NULL, '2026-11-02', 100, 'Waiting review', 'pending', 1)`
      )
      .bind(managerId)
      .run();
    await assert.rejects(
      requireDb(env)
        .prepare(
          `INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by)
           VALUES (?, '2026-11-02', 100, 'Nope', 'later', 1)`
        )
        .bind(managerId)
        .run(),
      /CHECK/
    );
    await requireDb(env)
      .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, '2026-11-02', 100, NULL, 1)`)
      .bind(managerId)
      .run();
    await assert.rejects(requireDb(env).prepare(`DELETE FROM managers WHERE id = ?`).bind(managerId).run(), /FOREIGN KEY/);
    await assert.rejects(
      requireDb(env)
        .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, created_by) VALUES (?, '2026-11-02', 0, 1)`)
        .bind(managerId)
        .run(),
      /CHECK/
    );
  });
});

describe("manager owed balance", () => {
  test("opening plus share plus approved reimbursements minus payouts carries forward", () => {
    // $25 share is the existing half-up helper: 25% of a $100 fee.
    assert.equal(managerShareCents(10000, 2500), 2500);
    const balances = buildManagerBalances({
      shareByMonth: [
        { month: "2026-11", shareCents: 2500 },
        { month: "2026-12", shareCents: managerShareCents(10005, 1000) },
      ],
      reimbursements: [
        { date: "2026-11-03", amountCents: 2000, status: "approved" },
        { date: "2026-11-04", amountCents: 5000, status: "pending" },
        { date: "2026-11-05", amountCents: 5000, status: "declined" },
        { date: "2026-10-15", amountCents: 9000, status: "approved", countFrom: DEFAULT_LEDGER_START_DATE },
      ],
      payouts: [
        { date: "2026-10-31", amountCents: 7000, countFrom: DEFAULT_LEDGER_START_DATE },
        { date: "2026-11-20", amountCents: 1000 },
        { date: "2026-12-01", amountCents: 4000 },
      ],
      throughMonth: "2026-12",
      currentMonth: "2026-12",
    });
    const november = balanceThrough(balances, "2026-11", "2026-12");
    const december = balanceThrough(balances, "2026-12", "2026-12");
    assert.equal(november.openingOwedCents, 0);
    assert.equal(november.shareCents, 2500);
    assert.equal(november.reimbursementCents, 2000);
    assert.equal(november.payoutCents, 1000);
    assert.equal(november.closingCents, 4500);
    assert.equal(november.endingOwedCents, 3500);
    assert.equal(november.owedCents, 3500);
    assert.equal(december.openingOwedCents, 3500);
    assert.equal(december.shareCents, 1001);
    assert.equal(december.payoutCents, 4000);
    assert.equal(december.endingOwedCents, 501);
    assert.equal(december.owedCents, 501);
    assert.equal(december.overpaidCents, 0);
  });

  test("a negative ending is an overpayment and does not rewrite an earlier month", () => {
    const balances = buildManagerBalances({
      shareByMonth: [{ month: "2026-11", shareCents: 1000 }],
      reimbursements: [],
      payouts: [{ date: "2026-12-01", amountCents: 2500 }],
      throughMonth: "2026-12",
      currentMonth: "2026-12",
    });
    const november = balanceThrough(balances, "2026-11", "2026-12");
    const december = balanceThrough(balances, "2026-12", "2026-12");
    assert.equal(november.endingOwedCents, 1000);
    assert.equal(november.payoutCents, 0);
    assert.equal(december.openingOwedCents, 1000);
    assert.equal(december.endingOwedCents, -1500);
    assert.equal(december.owedCents, 0);
    assert.equal(december.overpaidCents, 1500);
  });

  test("a month before any counted activity opens and ends at zero", () => {
    const balances = buildManagerBalances({
      shareByMonth: [{ month: "2026-11", shareCents: 4000 }],
      reimbursements: [],
      payouts: [],
      throughMonth: "2026-10",
      currentMonth: "2026-12",
    });
    assert.deepEqual(balanceThrough(balances, "2026-10", "2026-12"), {
      month: "2026-10",
      openingOwedCents: 0,
      shareCents: 0,
      reimbursementCents: 0,
      closingCents: 0,
      payoutCents: 0,
      endingOwedCents: 0,
      owedCents: 0,
      overpaidCents: 0,
      open: false,
    });
  });

  test("month earnings keep a mid-month rate change and drop trips outside the month", () => {
    const accrual = buildManagerAccrual({
      rates: [
        { share_bps: 1000, effective_from: "2026-11-01" },
        { share_bps: 2000, effective_from: "2026-11-15" },
      ],
      assignments: [{ id: 1, car_id: 7, start_date: "2026-11-01", end_date: "2026-12-01" }],
      tripsByCar: new Map([
        [
          7,
          [
            trip({ id: 1, startDate: "2026-11-10", endDate: "2026-11-13", incomeCents: 50000 }),
            trip({ id: 2, startDate: "2026-11-16", endDate: "2026-11-19", incomeCents: 50000 }),
            trip({ id: 3, startDate: "2026-12-02", endDate: "2026-12-05", incomeCents: 50000 }),
          ],
        ],
      ]),
    });
    const november = earningsForMonth(accrual.trips, "2026-11");
    assert.deepEqual(
      november.trips.map((row) => [row.tripId, row.shareBps, row.shareCents]),
      [
        [1, 1000, 1000],
        [2, 2000, 2000],
      ]
    );
    assert.equal(earningsForMonth(accrual.trips, "2026-12").trips.length, 0);
    const rates = shareRatesCoveringMonth(
      [
        { share_bps: 1000, effective_from: "2026-11-01" },
        { share_bps: 2000, effective_from: "2026-11-15" },
      ],
      "2026-11"
    );
    assert.deepEqual(rates, [
      { shareBps: 1000, effectiveFrom: "2026-11-01" },
      { shareBps: 2000, effectiveFrom: "2026-11-15" },
    ]);
    assert.match(shareMathLine(rates), /Share is the fee times that rate, rounded half up to the cent/);
    assert.match(shareMathLine(rates), /20% \(under 7 days\)/);
  });
});

describe("manager ledger API", () => {
  test("month totals, carry, payouts, reimbursements, and a payout that is not rewritten", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await seedCar(env, "LEDG001", "1HGCM82633A004352");
    const managerId = await addManager(env, "Nia Ledger", "nia.ledger@example.com", 2500);
    assert.equal(
      (await call(env, "POST", `/api/portal/admin/cars/${carId}/managers`, { managerId, startDate: "2026-11-01" })).status,
      201
    );
    // Before the car's ledger start: stored, but not share.
    await seedTrip(env, carId, "before", "2026-10-20", "2026-10-23", 50000);
    // 3 days, 20% of $500 = $100 fee, 25% share = $25. Same tiers as statement.ts.
    await seedTrip(env, carId, "nov", "2026-11-02", "2026-11-05", 50000);
    await seedTrip(env, carId, "skipped", "2026-11-08", "2026-11-09", 50000, 0);

    const early = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-10`);
    assert.equal(early.status, 200);
    const earlyBalance = early.data?.balance as { openingOwedCents: number; endingOwedCents: number; shareCents: number };
    assert.equal(earlyBalance.openingOwedCents, 0);
    assert.equal(earlyBalance.shareCents, 0);
    assert.equal(earlyBalance.endingOwedCents, 0);

    const claim = await call(env, "POST", `/api/portal/admin/managers/${managerId}/reimbursements`, {
      date: "2026-11-06",
      amountCents: 2000,
      description: "Wiper blades",
      plate: "ledg-001",
      status: "approved",
    });
    assert.equal(claim.status, 201, claim.text);
    assert.equal((claim.data?.reimbursement as { plate: string; status: string }).plate, "LEDG001");
    assert.equal((claim.data?.reimbursement as { status: string }).status, "approved");

    await requireDb(env)
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, plate, date, amount_cents, description, status, created_by)
         VALUES (?, 'LEDG001', '2026-11-07', 9000, 'Still waiting', 'pending', 1),
                (?, 'LEDG001', '2026-11-08', 8000, 'Not accepted', 'declined', 1)`
      )
      .bind(managerId, managerId)
      .run();

    const payout = await call(env, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-11-18",
      amountCents: 1000,
      note: "November share",
    });
    assert.equal(payout.status, 201, payout.text);
    const payoutId = (payout.data?.payout as { id: number; amountCents: number }).id;
    assert.equal((payout.data?.payout as { amountCents: number }).amountCents, 1000);

    const november = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-11`);
    assert.equal(november.status, 200);
    const report = november.data as {
      month: string;
      open: boolean;
      summary: { shareCents: number; reimbursementCents: number; payoutCents: number; owedCents: number; endingOwedCents: number };
      earningsByTrip: { shareCents: number; shareBps: number; platform: string }[];
      earningsByCar: { tripCount: number; shareCents: number; licensePlate: string }[];
      reimbursements: { amountCents: number }[];
      pendingReimbursements: { status: string; amountCents: number }[];
      payouts: { id: number; amountCents: number }[];
      balance: { openingOwedCents: number; endingOwedCents: number };
      shareMath: string;
    };
    assert.equal(report.month, "2026-11");
    assert.equal(report.open, "2026-11" >= currentMonthEastern());
    assert.equal(report.summary.shareCents, 2500);
    assert.equal(report.summary.reimbursementCents, 2000);
    assert.equal(report.summary.payoutCents, 1000);
    assert.equal(report.balance.openingOwedCents, 0);
    assert.equal(report.balance.endingOwedCents, 3500);
    assert.equal(report.summary.owedCents, 3500);
    assert.equal(report.earningsByTrip.length, 1);
    assert.equal(report.earningsByTrip[0].shareCents, 2500);
    assert.equal(report.earningsByTrip[0].shareBps, 2500);
    assert.equal(report.earningsByCar[0].tripCount, 1);
    assert.equal(report.earningsByCar[0].licensePlate, "LEDG001");
    assert.equal(report.reimbursements.length, 1);
    assert.deepEqual(
      report.pendingReimbursements.map((row) => row.status).sort(),
      ["declined", "pending"]
    );
    assert.equal(JSON.stringify(november.data).includes("externalTripId"), false);
    assert.match(report.shareMath, /rounded half up to the cent/);
    assert.match(report.shareMath, /25% from 2026-11-01/);

    const list = await call(env, "GET", "/api/portal/admin/managers?month=2026-11");
    assert.equal(list.status, 200);
    assert.equal(list.data?.month, "2026-11");
    const row = (list.data?.managers as { id: number; monthShareCents: number; balanceOwedCents: number }[]).find(
      (item) => item.id === managerId
    );
    assert.equal(row?.monthShareCents, 2500);
    assert.equal(row?.balanceOwedCents, 3500);

    // A later trip changes share. The recorded payout stays 1000.
    await seedTrip(env, carId, "nov-late", "2026-11-20", "2026-11-23", 50000);
    const afterImport = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-11`);
    const after = afterImport.data?.summary as { shareCents: number; payoutCents: number; endingOwedCents: number };
    assert.equal(after.shareCents, 5000);
    assert.equal(after.payoutCents, 1000);
    assert.equal(after.endingOwedCents, 6000);
    const still = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-11`);
    const stored = (still.data?.payouts as { id: number; amountCents: number }[]).find((item) => item.id === payoutId);
    assert.equal(stored?.amountCents, 1000);

    // December carries 6000. A trip after the manager is unassigned earns nothing.
    assert.equal(
      (await call(env, "POST", `/api/portal/admin/cars/${carId}/managers`, { managerId: null, startDate: "2026-12-01" })).status,
      200
    );
    await seedTrip(env, carId, "after-unassign", "2026-12-02", "2026-12-05", 50000);
    const decPayout = await call(env, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-12-01",
      amountCents: 7000,
      note: "Share and reimbursement",
    });
    assert.equal(decPayout.status, 201, decPayout.text);
    const december = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-12`);
    const dec = december.data?.balance as {
      openingOwedCents: number;
      shareCents: number;
      endingOwedCents: number;
      owedCents: number;
      overpaidCents: number;
    };
    assert.equal(dec.openingOwedCents, 6000);
    assert.equal(dec.shareCents, 0);
    assert.equal(dec.endingOwedCents, -1000);
    assert.equal(dec.owedCents, 0);
    assert.equal(dec.overpaidCents, 1000);

    const removed = await call(
      env,
      "DELETE",
      `/api/portal/admin/managers/${managerId}/payouts/${(decPayout.data?.payout as { id: number }).id}`
    );
    assert.equal(removed.status, 200);
    const restored = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-12`);
    assert.equal((restored.data?.balance as { endingOwedCents: number }).endingOwedCents, 6000);
    assert.equal((await call(env, "DELETE", `/api/portal/admin/managers/${managerId}/payouts/99999`)).status, 404);
  });

  test("a reimbursement before that car's ledger start is refused, and a no-plate one uses the portal start", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await seedCar(env, "LEDG002", "2HGCM82633A004353");
    await requireDb(env).prepare(`UPDATE cars SET ledger_start_date = '2026-12-01' WHERE id = ?`).bind(carId).run();
    const managerId = await addManager(env, "Owen Ledger", "owen.ledger@example.com");
    const tooEarly = await call(env, "POST", `/api/portal/admin/managers/${managerId}/reimbursements`, {
      date: "2026-11-15",
      amountCents: 1500,
      description: "Cabin filter",
      plate: "LEDG002",
    });
    assert.equal(tooEarly.status, 400);
    assert.match(String((tooEarly.data?.fields as { date?: string }).date), /2026-12-01/);
    const onStart = await call(env, "POST", `/api/portal/admin/managers/${managerId}/reimbursements`, {
      date: "2026-12-01",
      amountCents: 1500,
      description: "Cabin filter",
      plate: "LEDG002",
    });
    assert.equal(onStart.status, 201, onStart.text);
    const noPlateEarly = await call(env, "POST", `/api/portal/admin/managers/${managerId}/reimbursements`, {
      date: "2026-10-31",
      amountCents: 100,
      description: "Parking",
      plate: null,
    });
    assert.equal(noPlateEarly.status, 400);
    const payoutEarly = await call(env, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-10-31",
      amountCents: 100,
      note: "Too early",
    });
    assert.equal(payoutEarly.status, 400);
  });

  test("rejects a bad month, a future date, an unknown plate, and payment details in a note", async () => {
    const env = devEnv(PANAMERICA);
    const managerId = await addManager(env, "Bea Ledger", "bea.ledger@example.com");
    for (const month of ["2026-13", "2026-1", "2026-00"]) {
      const bad = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=${month}`);
      assert.equal(bad.status, 400, month);
      assert.match(String((bad.data?.fields as { month?: string }).month), /YYYY-MM/);
      const list = await call(env, "GET", `/api/portal/admin/managers?month=${month}`);
      assert.equal(list.status, 400, month);
    }
    const omitted = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger`);
    assert.equal(omitted.status, 200);
    assert.equal(omitted.data?.month, currentMonthEastern());
    const list = await call(env, "GET", "/api/portal/admin/managers");
    assert.equal(list.data?.month, currentMonthEastern());

    const future = await call(env, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: nextDay(todayEastern()),
      amountCents: 100,
      note: "Tomorrow",
    });
    assert.equal(future.status, 400);
    const emailNote = await call(env, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-11-02",
      amountCents: 100,
      note: "send to pay@example.com",
    });
    assert.equal(emailNote.status, 400);
    const unknown = await call(env, "POST", `/api/portal/admin/managers/${managerId}/reimbursements`, {
      date: "2026-11-02",
      amountCents: 100,
      description: "Bolt",
      plate: "NO-SUCH",
    });
    assert.equal(unknown.status, 400);
    const pending = await call(env, "POST", `/api/portal/admin/managers/${managerId}/reimbursements`, {
      date: "2026-11-02",
      amountCents: 100,
      description: "Bolt",
      status: "pending",
    });
    assert.equal(pending.status, 400);
    assert.equal((await call(env, "GET", "/api/portal/admin/managers/99999/ledger")).status, 404);
    assert.equal(parseManagerPayout({ date: "2026-11-02", amountCents: 0 }, "2026-12-01").ok, false);
    assert.equal(parseManagerReimbursement({ date: "2026-11-02", amountCents: 100 }, "2026-12-01").ok, false);
  });

  test("signed out is 401 and a manager or owner is 403, including another manager's ledger", async () => {
    const env = devEnv(PANAMERICA);
    const first = await addManager(env, "Cara Ledger", "cara.ledger@example.com");
    const second = await addManager(env, "Dean Ledger", "dean.ledger@example.com");
    await requireDb(env)
      .prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Dealer', ?, 0)`)
      .bind(DEALER)
      .run();
    const signedOut = await call({ DB: env.DB }, "GET", `/api/portal/admin/managers/${first}/ledger?month=2026-11`);
    assert.equal(signedOut.status, 401);
    const dealer = { ...env, PORTAL_DEV_EMAIL: DEALER };
    const manager = { ...env, PORTAL_DEV_EMAIL: "cara.ledger@example.com" };
    for (const [who, envAs] of [
      ["dealer", dealer],
      ["manager", manager],
    ] as const) {
      for (const [method, path, body] of [
        ["GET", `/api/portal/admin/managers/${second}/ledger`, undefined],
        ["GET", "/api/portal/admin/managers?month=2026-11", undefined],
        ["POST", `/api/portal/admin/managers/${second}/payouts`, { date: "2026-11-02", amountCents: 100 }],
        ["POST", `/api/portal/admin/managers/${second}/reimbursements`, { date: "2026-11-02", amountCents: 100, description: "Bolt" }],
        ["DELETE", `/api/portal/admin/managers/${second}/payouts/1`, undefined],
      ] as const) {
        const result = await call(envAs, method, path, body);
        assert.equal(result.status, 403, `${who} ${method} ${path}`);
        assert.equal(result.data?.reason, "not_admin");
      }
    }
    assert.equal(Number((await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM manager_payouts`).first<{ n: number }>())?.n), 0);
  });

  test("reads still return share when the new tables are missing, and writes say the migration is pending", async () => {
    const env = devEnv(PANAMERICA);
    const managerId = await addManager(env, "Eve Ledger", "eve.ledger@example.com");
    await requireDb(env).prepare(`DROP TABLE manager_reimbursements`).run();
    await requireDb(env).prepare(`DROP TABLE manager_payouts`).run();
    const report = await call(env, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-11`);
    assert.equal(report.status, 200);
    assert.equal(report.data?.ledgerReady, false);
    assert.equal((report.data?.balance as { openingOwedCents: number }).openingOwedCents, 0);
    const write = await call(env, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-11-02",
      amountCents: 100,
    });
    assert.equal(write.status, 409);
    assert.equal(write.data?.reason, "migration_pending");
  });
});

describe("manager ledger page", () => {
  test("the list links to the report and the report renders the month, balance, and record forms", () => {
    const list = readFileSync("app/admin/managers/managers-admin.tsx", "utf8");
    const page = readFileSync("app/admin/managers/manager-ledger.tsx", "utf8");
    assert.match(list, /This month&apos;s share/);
    assert.match(list, /Balance owed/);
    assert.match(list, /Ledger/);
    assert.match(list, /managerLedgerHref/);
    assert.match(page, /type="month"/);
    assert.match(page, /Balance owed/);
    assert.match(page, /Record payout/);
    assert.match(page, /Record reimbursement/);
    assert.match(page, /window\.confirm\(`Delete this \$\{label\} record\?`\)/);
    assert.match(page, /report\.shareMath/);
    assert.match(
      readFileSync("lib/portal/manager-ledger.ts", "utf8"),
      /Share is the fee times that rate, rounded half up to the cent/
    );
    assert.match(page, /Earnings by car/);
    assert.match(page, /Earnings by trip/);
    assert.match(page, /"Company fee", "Delivery", "Share rate", "Share"/);
    assert.match(page, /formatUsdFromCents\(trip\.deliveryCents\)/);
    assert.doesNotMatch(page, /EXAMPLE/);
    assert.doesNotMatch(page, /guest/i);
    assert.doesNotMatch(page, /externalTripId/);
    assert.match(page, /No bank, account, or Zelle details/);
    assert.doesNotMatch(page, /routing/i);
    assert.match(readFileSync("app/admin/managers/page.tsx", "utf8"), /noindex/);
    assert.match(readFileSync("public/_redirects", "utf8"), /^\/admin\/managers\/\*  \/admin\/managers\/  200$/m);
    assert.equal(managerLedgerHref(4, "2026-11"), "/admin/managers/4/?month=2026-11");
    assert.deepEqual(managerPathTarget("/admin/managers/"), "list");
    assert.deepEqual(managerPathTarget("/admin/managers/12/"), { id: 12 });
    assert.equal(managerPathTarget("/admin/managers/abc/"), "not-found");
    assert.equal(managerPathTarget("/admin/managers/0/"), "not-found");
  });
});
