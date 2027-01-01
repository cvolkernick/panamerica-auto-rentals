/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { currentMonthEastern, todayEastern } from "../../lib/portal/ledger";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { call } from "./support";
import { createMemoryD1 } from "./memory-d1";
import { adminEnv, assignManager, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";

const FULL = "f".repeat(24) + "-team-ledger-full-0123456789";
const READ = "r".repeat(24) + "-team-ledger-read-0123456789";
const EXPENSE = "e".repeat(24) + "-team-ledger-expense-01234567";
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

async function seedWorld() {
  const db = createMemoryD1();
  const admin = {
    ...adminEnv(db),
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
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

  test("team tokens can list managers with balance owed; owner, other manager, and anon are rejected", async () => {
    const w = await seedWorld();
    for (const token of [FULL, READ, EXPENSE]) {
      const list = await team(w.admin, token, "GET", "/managers");
      assert.equal(list.status, 200, list.text);
      const row = (list.data!.managers as any[]).find((m) => m.id === w.managerId);
      assert.equal(row.name, "Ledger Manager");
      assert.equal(row.active, true);
      assert.equal(typeof row.balanceOwedCents, "number");
      assert.equal(JSON.stringify(list.data).includes("ledger.manager@example.com"), false);
      assert.equal(JSON.stringify(list.data).includes("accountEmail"), false);

      const one = await team(w.admin, token, "GET", `/managers/${w.managerId}`);
      assert.equal(one.status, 200, one.text);
      assert.equal(one.data!.manager.id, w.managerId);
      assert.equal(one.data!.manager.balanceOwedCents, row.balanceOwedCents);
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

  test("ledger running balance matches share plus reimbursements minus payouts", async () => {
    const w = await seedWorld();
    const ledger = await team(w.admin, FULL, "GET", `/managers/${w.managerId}/ledger`);
    assert.equal(ledger.status, 200, ledger.text);
    const entries = ledger.data!.entries as any[];
    assert.ok(entries.length >= 3, ledger.text);
    for (const entry of entries) {
      assert.equal(typeof entry.date, "string");
      assert.equal(typeof entry.description, "string");
      assert.equal(typeof entry.amountCents, "number");
      assert.ok(["owed", "paid", "pending"].includes(entry.status));
      assert.equal(typeof entry.runningBalanceOwedCents, "number");
      assert.ok("maintenanceItemId" in entry);
      assert.ok("expenseId" in entry);
    }
    let running = 0;
    for (const entry of entries) {
      if (entry.status === "pending") {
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
});
