/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { currentMonthEastern } from "../../lib/portal/ledger";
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

  test("assignment reuses the admin window rules, rejects overlap, ends with PATCH, and logs each write", async () => {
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
    assert.match(String(assigned.data?.warning), /before the current month/);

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

  test("a start date before the current month warns and recomputes manager share without changing the owner statement", async () => {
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

    const assigned = await team(env, "POST", `/managers/${managerId}/assignments`, {
      body: { car_id: carId, start_date: "2026-11-01" },
    });
    assert.equal(assigned.status, 201, assigned.text);
    assert.equal(typeof assigned.data?.warning, "string");
    assert.match(assigned.data.warning, /before the current month/);
    assert.match(assigned.data.warning, new RegExp(currentMonthEastern()));
    assert.ok("2026-11-01" < `${currentMonthEastern()}-01`);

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
});
