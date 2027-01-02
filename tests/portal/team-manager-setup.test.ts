/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test, type TestContext } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1 } from "./memory-d1";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

const FULL = "f".repeat(24) + "-team-setup-full-0123456789";
const READ = "r".repeat(24) + "-team-setup-read-0123456789";
const EXPENSE = "e".repeat(24) + "-team-setup-expense-01234567";
const PAYOUT = "p".repeat(24) + "-team-setup-payout-012345678";
const OPS = "o".repeat(24) + "-team-setup-ops-payout-012345";

async function team(
  env: PortalEnv,
  method: string,
  path: string,
  options: { token?: string | null; agent?: string | null; body?: unknown } = {}
) {
  const headers = new Headers();
  const token = options.token === undefined ? FULL : options.token;
  if (token) headers.set("authorization", `Bearer ${token}`);
  const agent = options.agent === undefined ? "Helm test" : options.agent;
  if (agent) headers.set("x-agent-name", agent);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, { method, headers, body }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as any) : null, text };
}

function envWith(db = createMemoryD1()): PortalEnv {
  return devEnv(PANAMERICA, {
    DB: db,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  });
}

async function seedCar(env: PortalEnv, n: number): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: `SET-00${n}`,
    vin: `1SETCAR${String(n).padStart(10, "0")}`,
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

async function seedRate(env: PortalEnv, managerId: number, bps = 1000, from = "2026-01-01") {
  await requireDb(env)
    .prepare(`INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by) VALUES (?, ?, ?, 1)`)
    .bind(managerId, bps, from)
    .run();
}

beforeEach(() => resetTeamRateLimit());

/** Existing window tests use November/December 2026 fixtures, written as of November 1, 2026. */
function fixtureTest(name: string, fn: (t: TestContext) => Promise<void>) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-01T17:00:00Z") });
    try {
      await fn(t);
    } finally {
      t.mock.timers.reset();
    }
  });
}

describe("team connector manager setup", () => {
  test("full token creates a name-only manager; other tokens and a missing agent name are refused", async () => {
    const env = envWith();
    const ownersBefore = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM owners`).first<{ n: number }>();
    const ratesBefore = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM manager_share_rates`).first<{ n: number }>();

    assert.equal((await team(env, "POST", "/managers", { token: null, body: { name: "No Token" } })).status, 401);
    assert.equal((await team(env, "POST", "/managers", { agent: null, body: { name: "No Agent" } })).status, 400);
    for (const token of [READ, EXPENSE, PAYOUT, OPS]) {
      const refused = await team(env, "POST", "/managers", { token, body: { name: "Scoped Out" } });
      assert.equal(refused.status, 403, refused.text);
    }
    assert.equal((await team(env, "POST", "/managers", { token: READ, body: { name: "Read" } })).data?.error, "read_only_token");

    const created = await team(env, "POST", "/managers", {
      body: { name: "  Nora   Setup ", email: "Nora.Contact@Example.com", phone: "(305) 555-0100" },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data?.manager.name, "Nora Setup");
    assert.equal(created.data?.manager.email, "nora.contact@example.com");
    assert.equal(created.data?.manager.phone, "+13055550100");
    assert.equal(created.data?.manager.has_portal_account, false);
    assert.equal(created.data?.manager.shareBps, null);
    assert.equal(typeof created.data?.writeLogId, "number");

    const id = created.data.manager.id as number;
    const row = await requireDb(env)
      .prepare(`SELECT account_id, contact_email, contact_phone FROM managers WHERE id = ?`)
      .bind(id)
      .first<{ account_id: number | null; contact_email: string; contact_phone: string }>();
    assert.equal(row?.account_id, null);
    assert.equal(row?.contact_email, "nora.contact@example.com");
    assert.equal(row?.contact_phone, "+13055550100");

    const ownersAfter = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM owners`).first<{ n: number }>();
    const ratesAfter = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM manager_share_rates`).first<{ n: number }>();
    assert.equal(Number(ownersAfter?.n), Number(ownersBefore?.n));
    assert.equal(Number(ratesAfter?.n), Number(ratesBefore?.n));
    const invites = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM owner_invites`).first<{ n: number }>();
    assert.equal(Number(invites?.n), 0);

    const log = await requireDb(env)
      .prepare(`SELECT agent_name, action, car_id, entity_id, after_json FROM team_write_log WHERE id = ?`)
      .bind(created.data.writeLogId)
      .first<any>();
    assert.equal(log.agent_name, "Helm test");
    assert.equal(log.action, "manager.create");
    assert.equal(log.car_id, null);
    assert.equal(Number(log.entity_id), id);
    assert.equal(JSON.parse(String(log.after_json)).shareBps, null);
  });

  test("create validates name, email, and phone the same way admin does, and refuses a split", async () => {
    const env = envWith();
    assert.equal((await team(env, "POST", "/managers", { body: {} })).status, 400);
    assert.equal((await team(env, "POST", "/managers", { body: { name: "bad@example.com" } })).status, 400);
    assert.equal((await team(env, "POST", "/managers", { body: { name: "Pat", email: "not-an-email" } })).status, 400);
    assert.equal((await team(env, "POST", "/managers", { body: { name: "Pat", phone: "123" } })).status, 400);
    const split = await team(env, "POST", "/managers", { body: { name: "Pat", shareBps: 1000 } });
    assert.equal(split.status, 400, split.text);
    assert.match(String(split.data?.fields?.shareBps ?? split.text), /admin-only/);

    const first = await team(env, "POST", "/managers", { body: { name: "Same Name" } });
    assert.equal(first.status, 201, first.text);
    const dup = await team(env, "POST", "/managers", { body: { name: "same name" } });
    assert.equal(dup.status, 409, dup.text);
    const managers = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM managers`).first<{ n: number }>();
    assert.equal(Number(managers?.n), 1);
  });

  fixtureTest("assignment reuses the admin window rules, rejects overlap, ends with PATCH, and logs each write", async () => {
    const env = envWith();
    const carId = await seedCar(env, 1);
    const ariel = await team(env, "POST", "/managers", { body: { name: "Ariel Setup" } });
    const ben = await team(env, "POST", "/managers", { body: { name: "Ben Setup" } });
    const arielId = ariel.data.manager.id as number;
    const benId = ben.data.manager.id as number;

    const noRate = await team(env, "POST", `/managers/${arielId}/assignments`, {
      body: { car_id: carId, start_date: "2026-12-01" },
    });
    assert.equal(noRate.status, 400, noRate.text);

    await seedRate(env, arielId, 1000, "2026-11-01");
    await seedRate(env, benId, 2000, "2026-11-01");

    for (const token of [READ, EXPENSE, PAYOUT, OPS]) {
      const refused = await team(env, "POST", `/managers/${arielId}/assignments`, {
        token,
        body: { car_id: carId, start_date: "2026-12-01" },
      });
      assert.equal(refused.status, 403, refused.text);
    }

    const assigned = await team(env, "POST", `/managers/${arielId}/assignments`, {
      body: { car_id: carId, start_date: "2026-12-01" },
    });
    assert.equal(assigned.status, 201, assigned.text);
    assert.equal(assigned.data?.assignment.manager_id, arielId);
    assert.equal(assigned.data?.assignment.end_date, null);
    assert.equal(assigned.data?.warning, undefined);

    const listed = await team(env, "GET", `/managers/${arielId}/assignments`, { token: READ });
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.data?.assignments.length, 1);

    const overlap = await team(env, "POST", `/managers/${benId}/assignments`, {
      body: { car_id: carId, start_date: "2026-12-01" },
    });
    assert.equal(overlap.status, 400, overlap.text);
    assert.match(String(overlap.data?.fields?.start_date ?? overlap.text), /after 2026-12-01/);

    const moved = await team(env, "POST", `/managers/${benId}/assignments`, {
      body: { car_id: carId, start_date: "2026-12-15" },
    });
    assert.equal(moved.status, 201, moved.text);
    const arielRows = await team(env, "GET", `/managers/${arielId}/assignments`);
    assert.equal(arielRows.data.assignments[0].endDate, "2026-12-15");

    const assignmentId = moved.data.assignment.id as number;
    const ended = await team(env, "PATCH", `/managers/${benId}/assignments/${assignmentId}`, {
      body: { end_date: "2026-12-20" },
    });
    assert.equal(ended.status, 200, ended.text);
    assert.equal(ended.data?.assignment.end_date, "2026-12-20");

    const logs = await requireDb(env)
      .prepare(`SELECT action, car_id, entity_id FROM team_write_log WHERE action LIKE 'manager%' ORDER BY id`)
      .all<{ action: string; car_id: number | null; entity_id: number }>();
    assert.deepEqual(
      logs.results.map((row) => row.action),
      ["manager.create", "manager.create", "manager_assignment.create", "manager_assignment.create", "manager_assignment.end"]
    );
    assert.equal(logs.results[2].car_id, carId);

    const rates = await requireDb(env)
      .prepare(`SELECT manager_id, share_bps, effective_from FROM manager_share_rates ORDER BY manager_id, id`)
      .all<{ manager_id: number; share_bps: number; effective_from: string }>();
    assert.deepEqual(
      rates.results.map((row) => [Number(row.manager_id), Number(row.share_bps), row.effective_from]),
      [
        [arielId, 1000, "2026-11-01"],
        [benId, 2000, "2026-11-01"],
      ]
    );
  });

  test("a team backdated start is refused; an admin backdated start recomputes manager share without changing the owner statement", async () => {
    const env = envWith();
    const carId = await seedCar(env, 2);
    const created = await team(env, "POST", "/managers", { body: { name: "Retro Manager" } });
    const managerId = created.data.manager.id as number;
    await seedRate(env, managerId, 1000, "2026-11-01");

    await requireDb(env)
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
         VALUES (?, 'turo', 'retro-trip', '2026-11-10', '2026-11-11', 'Completed', 1, 100000)`
      )
      .bind(carId)
      .run();

    const statementBefore = await team(env, "GET", `/cars/${carId}/statement?month=2026-11`);
    assert.equal(statementBefore.status, 200, statementBefore.text);
    const dueBefore = await team(env, "GET", `/managers/${managerId}/payout-due`);
    assert.equal(dueBefore.status, 200, dueBefore.text);
    assert.equal(dueBefore.data?.amountDueCents, 0);
    const ledgerBefore = await team(env, "GET", `/managers/${managerId}/ledger`);
    assert.equal(ledgerBefore.data?.entries?.length ?? 0, 0);

    const refused = await team(env, "POST", "/managers/" + managerId + "/assignments", {
      body: { car_id: carId, start_date: "2026-11-01" },
    });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.data?.error, "backdate_not_allowed");
    const unchanged = await team(env, "GET", "/managers/" + managerId + "/payout-due");
    assert.equal(unchanged.data?.amountDueCents, 0);

    // Backdating remains available to portal admins.
    const assigned = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/managers", {
      managerId,
      startDate: "2026-11-01",
    });
    assert.equal(assigned.status, 201, assigned.text);

    const statementAfter = await team(env, "GET", `/cars/${carId}/statement?month=2026-11`);
    assert.equal(statementAfter.status, 200, statementAfter.text);
    assert.deepEqual(statementAfter.data, statementBefore.data);
    assert.equal((statementAfter.data?.statement as { managementFeeCents: number }).managementFeeCents, 20000);

    // 1-day Turo trip, $1,000 payout, 20% fee = $200. Existing split 10% = $20.00.
    const dueAfter = await team(env, "GET", `/managers/${managerId}/payout-due`);
    assert.equal(dueAfter.status, 200, dueAfter.text);
    assert.equal(dueAfter.data?.accruedShareCents, 2000);
    assert.equal(dueAfter.data?.amountDueCents, 2000);

    const ledgerAfter = await team(env, "GET", `/managers/${managerId}/ledger?from=2026-11-01&to=2026-11-30`);
    assert.equal(ledgerAfter.status, 200, ledgerAfter.text);
    const share = (ledgerAfter.data?.entries as any[]).find((row) => row.kind === "share");
    assert.ok(share, ledgerAfter.text);
    assert.equal(share.amountCents, 2000);

    const rates = await requireDb(env)
      .prepare(`SELECT share_bps FROM manager_share_rates WHERE manager_id = ?`)
      .bind(managerId)
      .all<{ share_bps: number }>();
    assert.deepEqual(
      rates.results.map((row) => Number(row.share_bps)),
      [1000]
    );
  });

  test("writes answer migration_pending until the write-log actions exist", async () => {
    const env = envWith(createMemoryD1({ skip: ["0058_team_manager_setup_write_log.sql"] }));
    const created = await team(env, "POST", "/managers", { body: { name: "Pending Manager" } });
    assert.equal(created.status, 409, created.text);
    assert.equal(created.data?.reason, "migration_pending");
    const count = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM managers`).first<{ n: number }>();
    assert.equal(Number(count?.n), 0);
  });

  test("manager contact details are saved but do not reach the team write log", async () => {
    const env = envWith();
    const created = await team(env, "POST", "/managers", {
      body: { name: "Private Contact", email: "private@example.com", phone: "3055550100" },
    });
    assert.equal(created.status, 201, created.text);
    for (const token of [FULL, READ, EXPENSE]) {
      const log = await team(env, "GET", "/write-log", { token });
      assert.equal(log.status, 200, log.text);
      assert.equal(log.data.entries.length, 1);
      assert.equal(log.text.includes("private@example.com"), false);
      assert.equal(log.text.includes("+13055550100"), false);
      assert.equal(log.data.entries[0].after.hasContactEmail, true);
      assert.equal(log.data.entries[0].after.hasContactPhone, true);
    }
    const saved = await requireDb(env)
      .prepare("SELECT contact_email, contact_phone FROM managers WHERE id = ?")
      .bind(created.data.manager.id)
      .first<any>();
    assert.equal(saved.contact_email, "private@example.com");
    assert.equal(saved.contact_phone, "+13055550100");
  });

  async function setupTwoManagers(env: PortalEnv): Promise<[number, number]> {
    const ids: number[] = [];
    for (const name of ["Window One", "Window Two"]) {
      const created = await team(env, "POST", "/managers", { body: { name } });
      assert.equal(created.status, 201, created.text);
      ids.push(created.data.manager.id);
      await seedRate(env, created.data.manager.id);
    }
    return [ids[0], ids[1]];
  }

  fixtureTest("bounded assignments record both the start and the end in car history", async () => {
    const env = envWith();
    const db = requireDb(env);
    const [a, b] = await setupTwoManagers(env);
    for (const [n, start, end] of [
      [1, "2026-11-03", "2026-12-01"],
      [2, "2099-01-01", "2099-02-01"],
      [3, "2026-11-03", "2099-02-01"],
    ] as const) {
      const car = await seedCar(env, n);
      const previous = await team(env, "POST", "/managers/" + a + "/assignments", {
        body: { car_id: car, start_date: "2026-11-01" },
      });
      assert.equal(previous.status, 201, previous.text);
      const bounded = await team(env, "POST", "/managers/" + b + "/assignments", {
        body: { car_id: car, start_date: start, end_date: end },
      });
      assert.equal(bounded.status, 201, bounded.text);
      const history = await db
        .prepare("SELECT manager_id, start_date, end_date FROM car_assignment_history WHERE car_id = ? ORDER BY id")
        .bind(car)
        .all<any>();
      const tail = history.results.slice(-3).map((r) => ({ ...r }));
      assert.deepEqual(tail, [
        { manager_id: a, start_date: "2026-11-01", end_date: start },
        { manager_id: b, start_date: start, end_date: end },
        { manager_id: null, start_date: end, end_date: null },
      ]);
    }
    const emptyCar = await seedCar(env, 4);
    const past = await team(env, "POST", "/managers/" + a + "/assignments", {
      body: { car_id: emptyCar, start_date: "2026-11-05", end_date: "2026-11-10" },
    });
    assert.equal(past.status, 201, past.text);
    const recorded = await db
      .prepare("SELECT start_date, end_date FROM car_assignment_history WHERE car_id = ? AND manager_id = ?")
      .bind(emptyCar, a)
      .first<any>();
    assert.deepEqual({ ...recorded }, { start_date: "2026-11-05", end_date: "2026-11-10" });
  });

  fixtureTest("concurrent assignment and end writes roll back when the car changed", async () => {
    const env = envWith();
    const db: any = requireDb(env);
    const [a, b] = await setupTwoManagers(env);
    const car = await seedCar(env, 1);
    const original = db.batch.bind(db);

    async function interleave(inner: () => Promise<unknown>, outer: () => Promise<{ status: number; data: any; text: string }>) {
      let injected = false;
      db.batch = async (statements: any[]) => {
        if (!injected) {
          injected = true;
          await inner();
        }
        return original(statements);
      };
      try {
        return await outer();
      } finally {
        db.batch = original;
      }
    }

    const bounded = (manager: number) =>
      team(env, "POST", "/managers/" + manager + "/assignments", {
        body: { car_id: car, start_date: "2026-11-01", end_date: "2026-12-01" },
      });
    const raced = await interleave(
      async () => assert.equal((await bounded(b)).status, 201),
      () => bounded(a)
    );
    assert.equal(raced.status, 409, raced.text);
    assert.equal(raced.data.reason, "assignment_changed");
    const rows = await db.prepare("SELECT manager_id FROM car_manager_assignments WHERE car_id = ?").bind(car).all();
    assert.deepEqual(rows.results.map((r: any) => Number(r.manager_id)), [b]);
    const countLogs = async (action: string) =>
      Number((await db.prepare("SELECT COUNT(*) AS n FROM team_write_log WHERE car_id = ? AND action = ?").bind(car, action).first()).n);
    assert.equal(await countLogs("manager_assignment.create"), 1);

    const open = await team(env, "POST", "/managers/" + a + "/assignments", {
      body: { car_id: car, start_date: "2026-12-01" },
    });
    assert.equal(open.status, 201, open.text);
    const end = (date: string) =>
      team(env, "PATCH", "/managers/" + a + "/assignments/" + open.data.assignment.id, { body: { end_date: date } });
    const endRace = await interleave(
      async () => assert.equal((await end("2026-12-10")).status, 200),
      () => end("2026-12-20")
    );
    assert.equal(endRace.status, 409, endRace.text);
    assert.equal(await countLogs("manager_assignment.end"), 1);
    const ended = await db.prepare("SELECT end_date FROM car_manager_assignments WHERE id = ?").bind(open.data.assignment.id).first();
    assert.equal(ended.end_date, "2026-12-10");
  });

  test("an earlier day in the current month is refused; today and future dates are allowed", async (t) => {
    const env = envWith();
    const [a] = await setupTwoManagers(env);
    const cars = [await seedCar(env, 1), await seedCar(env, 2), await seedCar(env, 3)];
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-15T17:00:00Z") });
    try {
      const dates = ["2027-01-03", "2027-01-15", "2027-01-20"];
      for (let i = 0; i < dates.length; i++) {
        const result = await team(env, "POST", "/managers/" + a + "/assignments", {
          body: { car_id: cars[i], start_date: dates[i] },
        });
        if (i === 0) {
          assert.equal(result.status, 409, result.text);
          assert.equal(result.data.error, "backdate_not_allowed");
        } else {
          assert.equal(result.status, 201, result.text);
          assert.equal(result.data.warning, undefined);
        }
      }
    } finally {
      t.mock.timers.reset();
    }
  });

  fixtureTest("a failed audit insert rolls back manager creation, assignment and ending", async () => {
    const memory = createMemoryD1();
    const env = envWith(memory);
    const [a, b] = await setupTwoManagers(env);
    const car = await seedCar(env, 1);
    const open = await team(env, "POST", "/managers/" + a + "/assignments", {
      body: { car_id: car, start_date: "2026-11-01" },
    });
    assert.equal(open.status, 201, open.text);
    const snapshot = async () => {
      const out: unknown[] = [];
      for (const table of ["managers", "car_manager_assignments", "car_assignment_history", "team_write_log"]) {
        out.push((await memory.prepare("SELECT * FROM " + table + " ORDER BY id").all()).results);
      }
      return JSON.stringify(out);
    };
    const before = await snapshot();
    memory.exec("CREATE TRIGGER fail_review_audit BEFORE INSERT ON team_write_log WHEN NEW.agent_name <> '' BEGIN SELECT RAISE(ABORT, 'audit failed'); END;");
    await team(env, "POST", "/managers", { body: { name: "Rollback Manager" } }).catch(() => null);
    await team(env, "POST", "/managers/" + b + "/assignments", {
      body: { car_id: car, start_date: "2026-12-01", end_date: "2026-12-10" },
    }).catch(() => null);
    await team(env, "PATCH", "/managers/" + a + "/assignments/" + open.data.assignment.id, {
      body: { end_date: "2026-12-15" },
    }).catch(() => null);
    assert.equal(await snapshot(), before);
  });

  test("team routes reject yesterday and past end dates without writing, and allow today and future dates", async (t) => {
    const env = envWith();
    const db = requireDb(env);
    const [a, b] = await setupTwoManagers(env);
    const cars = [await seedCar(env, 1), await seedCar(env, 2), await seedCar(env, 3)];
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-10T17:00:00Z") });
    try {
      const existing = await team(env, "POST", "/managers/" + a + "/assignments", {
        body: { car_id: cars[2], start_date: "2027-01-10" },
      });
      assert.equal(existing.status, 201, existing.text);
      t.mock.timers.setTime(new Date("2027-01-15T17:00:00Z").getTime());

      const snapshot = async () => {
        const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all<{ name: string }>();
        const out: Record<string, unknown> = {};
        for (const { name } of tables.results) {
          out[name] = (await db.prepare('SELECT * FROM "' + name + '"').all()).results;
        }
        return JSON.stringify(out);
      };
      const before = await snapshot();
      const rejects = [
        await team(env, "POST", "/managers/" + a + "/assignments", { body: { car_id: cars[0], start_date: "2027-01-14" } }),
        await team(env, "POST", "/managers/" + a + "/assignments", {
          body: { car_id: cars[0], start_date: "2027-01-14", end_date: "2027-01-20" },
        }),
        await team(env, "PATCH", "/managers/" + a + "/assignments/" + existing.data.assignment.id, {
          body: { end_date: "2027-01-14" },
        }),
        await team(env, "POST", "/cars/" + cars[2] + "/manager", { body: { managerId: b, startDate: "2027-01-14" } }),
        await team(env, "DELETE", "/cars/" + cars[2] + "/manager", { body: { startDate: "2027-01-14" } }),
        await team(env, "DELETE", "/cars/" + cars[2] + "/manager?startDate=2027-01-14"),
      ];
      for (const result of rejects) {
        assert.equal(result.status, 409, result.text);
        assert.equal(result.data?.error, "backdate_not_allowed");
        assert.equal(result.data?.reason, "backdate_not_allowed");
        assert.match(String(result.data?.message), /admin-only/);
      }
      assert.equal(await snapshot(), before);

      const today = await team(env, "POST", "/managers/" + a + "/assignments", {
        body: { car_id: cars[0], start_date: "2027-01-15" },
      });
      assert.equal(today.status, 201, today.text);
      assert.equal(today.data?.warning, undefined);

      const future = await team(env, "PATCH", "/managers/" + a + "/assignments/" + today.data.assignment.id, {
        body: { end_date: "2027-01-20" },
      });
      assert.equal(future.status, 200, future.text);
      assert.equal(future.data?.assignment.end_date, "2027-01-20");

      const endToday = await team(env, "PATCH", "/managers/" + a + "/assignments/" + existing.data.assignment.id, {
        body: { end_date: "2027-01-15" },
      });
      assert.equal(endToday.status, 200, endToday.text);
      assert.equal(endToday.data?.assignment.end_date, "2027-01-15");

      const legacy = await team(env, "POST", "/cars/" + cars[1] + "/manager", { body: { managerId: b, startDate: "2027-01-15" } });
      assert.equal(legacy.status, 201, legacy.text);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("backdating is decided by midnight in America/New_York, in winter and summer", async (t) => {
    const env = envWith();
    const db = requireDb(env);
    const [a] = await setupTwoManagers(env);
    const cars: number[] = [];
    for (let i = 1; i <= 8; i++) cars.push(await seedCar(env, i));
    let next = 0;
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-16T04:59:59Z") });
    try {
      const cases = [
        // Winter: midnight ET is 05:00 UTC the next day.
        { before: "2027-01-16T04:59:59Z", after: "2027-01-16T05:00:00Z", day: "2027-01-15", previous: "2027-01-01" },
        // Summer: midnight ET is 04:00 UTC the next day.
        { before: "2027-07-16T03:59:59Z", after: "2027-07-16T04:00:00Z", day: "2027-07-15", previous: "2027-07-01" },
      ];
      for (const c of cases) {
        t.mock.timers.setTime(new Date(c.previous + "T17:00:00Z").getTime());
        const ends: number[] = [];
        for (let i = 0; i < 2; i++) {
          const created = await team(env, "POST", "/managers/" + a + "/assignments", {
            body: { car_id: cars[next++], start_date: c.previous },
          });
          assert.equal(created.status, 201, created.text);
          ends.push(created.data.assignment.id);
        }

        t.mock.timers.setTime(new Date(c.before).getTime());
        const startBefore = await team(env, "POST", "/managers/" + a + "/assignments", {
          body: { car_id: cars[next++], start_date: c.day },
        });
        assert.equal(startBefore.status, 201, startBefore.text);
        const endBefore = await team(env, "PATCH", "/managers/" + a + "/assignments/" + ends[0], { body: { end_date: c.day } });
        assert.equal(endBefore.status, 200, endBefore.text);

        t.mock.timers.setTime(new Date(c.after).getTime());
        const counts = async () => {
          const out: number[] = [];
          for (const table of ["car_manager_assignments", "car_assignment_history", "team_write_log"]) {
            const row = await db.prepare("SELECT COUNT(*) AS n FROM " + table).first<{ n: number }>();
            out.push(Number(row?.n));
          }
          return out;
        };
        const beforeCounts = await counts();
        const startAfter = await team(env, "POST", "/managers/" + a + "/assignments", {
          body: { car_id: cars[next++], start_date: c.day },
        });
        assert.equal(startAfter.status, 409, startAfter.text);
        assert.equal(startAfter.data?.error, "backdate_not_allowed");
        const endAfter = await team(env, "PATCH", "/managers/" + a + "/assignments/" + ends[1], { body: { end_date: c.day } });
        assert.equal(endAfter.status, 409, endAfter.text);
        assert.equal(endAfter.data?.error, "backdate_not_allowed");
        assert.deepEqual(await counts(), beforeCounts);
        const stillOpen = await db.prepare("SELECT end_date FROM car_manager_assignments WHERE id = ?").bind(ends[1]).first<{ end_date: string | null }>();
        assert.equal(stillOpen?.end_date, null);

        const nextDay = c.day.slice(0, 8) + "16";
        const allowed = await team(env, "PATCH", "/managers/" + a + "/assignments/" + ends[1], { body: { end_date: nextDay } });
        assert.equal(allowed.status, 200, allowed.text);
      }
    } finally {
      t.mock.timers.reset();
    }
  });

});
