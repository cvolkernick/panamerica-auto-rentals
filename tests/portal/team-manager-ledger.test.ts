/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { currentMonthEastern, todayEastern } from "../../lib/portal/ledger";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { redactTeamText } from "../../lib/portal/team-guard";
import { call } from "./support";
import { createMemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";

const FULL = "f".repeat(24) + "-team-ledger-full-0123456789";
const READ = "r".repeat(24) + "-team-ledger-read-0123456789";
const EXPENSE = "e".repeat(24) + "-team-ledger-expense-01234567";
const PAYOUT = "p".repeat(24) + "-team-ledger-payout-012345678";
const OPS = "o".repeat(24) + "-team-ledger-ops-payout-012345";
const AGENT = "Helm test";

async function team(env: PortalEnv, token: string | null, method: string, path: string) {
  const headers = new Headers({ "x-agent-name": AGENT });
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, { method, headers }),
    { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined }
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function seedWorld() {
  const db = createMemoryD1();
  const admin = {
    ...adminEnv(db),
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  };
  const ownerId = await seedOwner(db, "Ledger Owner", "ledger.owner@example.com");
  const carId = await seedCar(db, "LED1", "5YJ3E1EA7MF000921", ownerId);
  const manager = await seedManager(db, "Ledger Manager", "ledger.manager@example.com");
  const other = await seedManager(db, "Other Manager", "other.manager@example.com");
  await assignManager(db, carId, manager.id, "2026-11-01");
  const today = todayEastern();
  await db
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
       VALUES (?, 'turo', 'ledger-trip', ?, ?, 'Completed', 1, 100000)`
    )
    .bind(carId, today, today)
    .run();
  const reimbursement = await call(admin, "POST", `/api/portal/admin/managers/${manager.id}/reimbursements`, {
    date: today,
    amountCents: 4500,
    description: "Washer fluid",
  });
  assert.equal(reimbursement.status, 201, reimbursement.text);
  const payout = await call(admin, "POST", `/api/portal/admin/managers/${manager.id}/payouts`, {
    date: today,
    amountCents: 1000,
    note: "Partial",
  });
  assert.equal(payout.status, 201, payout.text);
  return {
    admin,
    db,
    ownerEmail: "ledger.owner@example.com",
    managerEmail: "ledger.manager@example.com",
    otherManagerEmail: "other.manager@example.com",
    managerId: manager.id,
    otherManagerId: other.id,
    today,
  };
}

describe("team manager ledger reads", () => {
  beforeEach(() => resetTeamRateLimit());

  test("full and read tokens can list managers and read money; owner, other manager, and anon are rejected", async () => {
    const w = await seedWorld();
    for (const token of [FULL, READ, EXPENSE]) {
      const list = await team(w.admin, token, "GET", "/managers");
      assert.equal(list.status, 200, list.text);
      const row = (list.data!.managers as any[]).find((m) => m.id === w.managerId);
      assert.equal(row.name, "Ledger Manager");
      assert.equal(row.active, true);
      assert.equal("balanceOwedCents" in row, false);
      assert.equal("endingOwedCents" in row, false);
      assert.equal(JSON.stringify(list.data).includes("ledger.manager@example.com"), false);
      assert.equal(JSON.stringify(list.data).includes("accountEmail"), false);
    }

    for (const token of [FULL, READ]) {
      const one = await team(w.admin, token, "GET", `/managers/${w.managerId}`);
      assert.equal(one.status, 200, one.text);
      assert.equal(one.data!.manager.id, w.managerId);
      assert.equal(typeof one.data!.manager.balanceOwedCents, "number");
    }

    const owner = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/team/managers/${w.managerId}`, {
        headers: { "x-agent-name": AGENT },
      }),
      { ...w.admin, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: w.ownerEmail }
    );
    assert.equal(owner.status, 401);
    const other = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/team/managers/${w.managerId}/ledger`, {
        headers: { "x-agent-name": AGENT },
      }),
      { ...w.admin, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: w.otherManagerEmail }
    );
    assert.equal(other.status, 401);
    const anon = await team(w.admin, null, "GET", `/managers/${w.managerId}/payout-due`);
    assert.equal(anon.status, 401);
  });

  test("expense token gets 403 on manager money routes; payout tokens stay blocked", async () => {
    const w = await seedWorld();
    for (const path of [`/managers/${w.managerId}`, `/managers/${w.managerId}/ledger`, `/managers/${w.managerId}/payout-due`]) {
      const expense = await team(w.admin, EXPENSE, "GET", path);
      assert.equal(expense.status, 403, expense.text);
      assert.equal(expense.data!.reason, "manager_money_scope");
      for (const token of [PAYOUT, OPS]) {
        const blocked = await team(w.admin, token, "GET", path);
        assert.equal(blocked.status, 403, blocked.text);
        assert.equal(blocked.data!.reason, "payout_token_scope");
      }
    }
    const list = await team(w.admin, EXPENSE, "GET", "/managers");
    assert.equal(list.status, 200, list.text);
    const row = (list.data!.managers as any[]).find((m) => m.id === w.managerId);
    assert.equal("balanceOwedCents" in row, false);
    assert.equal("endingOwedCents" in row, false);
  });

  test("ledger running balance matches share plus reimbursements minus payouts", async () => {
    const w = await seedWorld();
    const ledger = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/ledger`);
    assert.equal(ledger.status, 200, ledger.text);
    assert.equal(ledger.data!.truncated, false);
    const entries = ledger.data!.entries as any[];
    assert.ok(entries.length >= 3, ledger.text);
    for (const entry of entries) {
      assert.equal(typeof entry.date, "string");
      assert.equal(typeof entry.description, "string");
      assert.equal(typeof entry.amountCents, "number");
      assert.ok(["owed", "paid", "pending", "declined", "excluded"].includes(entry.status));
      assert.equal(typeof entry.runningBalanceOwedCents, "number");
      assert.ok("maintenanceItemId" in entry);
      assert.ok("expenseId" in entry);
    }
    let running = 0;
    for (const entry of entries) {
      if (entry.status !== "owed" && entry.status !== "paid") {
        assert.equal(entry.runningBalanceOwedCents, running);
        continue;
      }
      if (entry.kind === "payout") running -= entry.amountCents;
      else running += entry.amountCents;
      assert.equal(entry.runningBalanceOwedCents, running);
    }
    assert.equal(ledger.data!.endingOwedCents, running);

    const month = currentMonthEastern();
    const adminLedger = await call(w.admin, "GET", `/api/portal/admin/managers/${w.managerId}/ledger?month=${month}`);
    assert.equal(adminLedger.status, 200, adminLedger.text);
    assert.equal(ledger.data!.endingOwedCents, (adminLedger.data?.summary as { endingOwedCents: number }).endingOwedCents);
    assert.equal(ledger.data!.owedCents, (adminLedger.data?.summary as { owedCents: number }).owedCents);

    const limited = await team(w.admin, READ, "GET", `/managers/${w.managerId}/ledger?from=${w.today}&to=${w.today}&limit=1`);
    assert.equal(limited.status, 200, limited.text);
    assert.equal((limited.data!.entries as any[]).length, 1);
    assert.equal(limited.data!.truncated, true);
  });

  test("payout-due matches the manager UI and admin ledger, and writes are refused", async () => {
    const w = await seedWorld();
    const teamDue = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/payout-due`);
    assert.equal(teamDue.status, 200, teamDue.text);
    assert.equal(typeof teamDue.data!.amountDueCents, "number");
    assert.equal(typeof teamDue.data!.partialsPaidCents, "number");
    assert.equal(teamDue.data!.lastPayout.amountCents, 1000);
    assert.equal(teamDue.data!.lastPayout.date, w.today);
    assert.equal(JSON.stringify(teamDue.data).includes("account"), false);
    assert.equal(JSON.stringify(teamDue.data).includes("bank"), false);

    const managerDue = await call(portalEnv(w.db, w.managerEmail), "GET", "/api/portal/manager/payout-due");
    assert.equal(managerDue.status, 200, managerDue.text);
    assert.equal(teamDue.data!.owedCents, managerDue.data!.owedCents);
    assert.equal(teamDue.data!.endingOwedCents, managerDue.data!.endingOwedCents);
    assert.equal(teamDue.data!.paidSoFarCents, managerDue.data!.paidSoFarCents);
    assert.equal(teamDue.data!.amountDueCents, managerDue.data!.owedCents);

    const month = currentMonthEastern();
    const adminLedger = await call(w.admin, "GET", `/api/portal/admin/managers/${w.managerId}/ledger?month=${month}`);
    assert.equal(teamDue.data!.owedCents, (adminLedger.data?.summary as { owedCents: number }).owedCents);
    assert.equal(teamDue.data!.endingOwedCents, (adminLedger.data?.summary as { endingOwedCents: number }).endingOwedCents);

    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      assert.equal((await team(w.admin, FULL, method, `/managers/${w.managerId}`)).status, 405);
      assert.equal((await team(w.admin, FULL, method, `/managers/${w.managerId}/ledger`)).status, 405);
      assert.equal((await team(w.admin, FULL, method, `/managers/${w.managerId}/payout-due`)).status, 405);
    }
    assert.equal((await team(w.admin, FULL, "GET", "/managers/99999/ledger")).status, 404);
  });

  test("ledger loads more than 100 reimbursements without binding one param per row", async () => {
    const w = await seedWorld();
    for (let i = 0; i < 101; i += 1) {
      await w.db
        .prepare(
          `INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by)
           VALUES (?, ?, 100, ?, 'approved', 1)`
        )
        .bind(w.managerId, w.today, `Bulk ${i}`)
        .run();
    }
    const ledger = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/ledger?limit=500`);
    assert.equal(ledger.status, 200, ledger.text);
    const reimbursements = (ledger.data!.entries as any[]).filter((row) => row.kind === "reimbursement");
    assert.ok(reimbursements.length >= 102, ledger.text);
  });

  test("ledger redacts emails, phones, and account-like digit runs", async () => {
    const w = await seedWorld();
    await w.db
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by)
         VALUES (?, ?, 200, ?, 'approved', 1)`
      )
      .bind(w.managerId, w.today, "Call 305-555-0199 or pay 123456789012 to ledger.manager@example.com")
      .run();
    await w.db
      .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, ?, 50, ?, 1)`)
      .bind(w.managerId, w.today, "Wire 9988776655")
      .run();
    const ledger = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/ledger`);
    assert.equal(ledger.status, 200, ledger.text);
    const text = JSON.stringify(ledger.data);
    assert.equal(text.includes("ledger.manager@example.com"), false);
    assert.equal(text.includes("305-555-0199"), false);
    assert.equal(text.includes("123456789012"), false);
    assert.equal(text.includes("9988776655"), false);
    assert.equal(redactTeamText("ok"), "ok");
  });

  test("redaction masks grouped account numbers but keeps dates, money, and short IDs", async () => {
    const cases: [string, string][] = [
      ["Account 1234 5678 9012", "Account [redacted]"],
      ["Account 1234-5678", "Account [redacted]"],
      ["Account 0012  3456", "Account [redacted]"],
      ["2027-01-01 1234-5678", "2027-01-01 [redacted]"],
      ["Payment $25.00 to 9876 5432 on 2027-01-02", "Payment $25.00 to [redacted] on 2027-01-02"],
    ];
    for (const [input, expected] of cases) assert.equal(redactTeamText(input), expected, input);

    const unchanged = [
      "2027-01-01",
      "Maintenance · expense date 2027-01-01 · oil change",
      "2027-01-01 - 2027-01-03",
      "01-02-2027",
      "$1,234.56 and $803.00",
      "1234.56 - 2500.75",
      "Expense #36, car 11, ref 1234 567",
      "Trip 12-34",
      "Share for 2026-12",
    ];
    for (const input of unchanged) assert.equal(redactTeamText(input), input, input);

    const w = await seedWorld();
    await w.db
      .prepare(
        "INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by) VALUES (?, ?, 200, ?, 'approved', 1)"
      )
      .bind(w.managerId, w.today, "Repair 2027-01-01 $120.50 account 1234 5678 9012")
      .run();
    await w.db
      .prepare("INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, ?, 50, ?, 1)")
      .bind(w.managerId, w.today, "Wire 1234-5678 ref 36")
      .run();
    const ledger = await team(w.admin, READ, "GET", "/managers/" + w.managerId + "/ledger");
    assert.equal(ledger.status, 200, ledger.text);
    const descriptions = (ledger.data!.entries as any[]).map((entry) => entry.description);
    assert.ok(descriptions.includes("Repair 2027-01-01 $120.50 account [redacted]"));
    assert.ok(descriptions.includes("Wire [redacted] ref 36"));
  });

  test("declined, pending, pre-start, and future-dated rows stay off the running balance", async () => {
    const w = await seedWorld();
    const before = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/ledger`);
    const owed = before.data!.endingOwedCents as number;
    await w.db
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by)
         VALUES (?, ?, 700, 'Waiting', 'pending', 1)`
      )
      .bind(w.managerId, w.today)
      .run();
    await w.db
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by)
         VALUES (?, ?, 800, 'No', 'declined', 1)`
      )
      .bind(w.managerId, w.today)
      .run();
    await w.db
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, plate, date, amount_cents, description, status, created_by)
         VALUES (?, 'LED1', '2026-10-15', 900, 'Before start', 'approved', 1)`
      )
      .bind(w.managerId)
      .run();
    const future = addDays(w.today, 3);
    await w.db
      .prepare(
        `INSERT INTO manager_reimbursements (manager_id, date, amount_cents, description, status, created_by)
         VALUES (?, ?, 1100, 'Later', 'approved', 1)`
      )
      .bind(w.managerId, future)
      .run();
    const ledger = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/ledger?limit=500`);
    assert.equal(ledger.status, 200, ledger.text);
    const entries = ledger.data!.entries as any[];
    assert.equal(entries.find((row) => row.description === "Waiting")?.status, "pending");
    assert.equal(entries.find((row) => row.description === "No")?.status, "declined");
    assert.equal(entries.find((row) => row.description === "Before start")?.status, "excluded");
    assert.equal(entries.find((row) => row.description === "Later")?.status, "excluded");
    const lastCounted = [...entries].reverse().find((row) => row.date <= w.today);
    assert.equal(lastCounted.runningBalanceOwedCents, owed);
    const later = entries.find((row) => row.description === "Later");
    assert.equal(later.runningBalanceOwedCents, lastCounted.runningBalanceOwedCents);
  });
});
