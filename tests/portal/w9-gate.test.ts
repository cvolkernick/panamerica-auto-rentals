/**
 * W-9 payout gate: $600 calendar-year threshold, banner, admin/team hold, override log.
 * Synthetic data and fake tax IDs only.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { W9GateBannerView } from "../../components/portal/w9-gate-banner";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { freezeClock, unfreezeClock } from "./freeze-clock";
import { call, PANAMERICA, requireDb, startLedgerEarly } from "./support";
import { createMemoryD1 } from "./memory-d1";

const OWNER_EMAIL = "w9.owner@example.test";
const MANAGER_EMAIL = "w9.manager@example.test";
const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";

before(() => freezeClock());
after(() => unfreezeClock());

function envFor(email: string, db: PortalEnv["DB"] = createMemoryD1()): PortalEnv {
  return {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: email,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  };
}

async function addOwner(env: PortalEnv, name: string, email: string): Promise<number> {
  const result = await requireDb(env).prepare(`INSERT INTO owners (name, email, is_admin) VALUES (?, ?, 0)`).bind(name, email).run();
  return Number(result.meta.last_row_id);
}

async function addCar(env: PortalEnv, ownerId: number, n: number): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: `W9G-${n}`,
    vin: `1W9GATE${String(n).padStart(10, "0")}`,
  });
  assert.equal(created.status, 201, created.text);
  const id = (created.data?.car as { id: number }).id;
  await startLedgerEarly(env, id);
  return id;
}

async function addIncome(env: PortalEnv, carId: number, cents: number) {
  await requireDb(env)
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_at, end_at, start_date, end_date, status,
                          counts_as_income, gross_cents, payout_cents)
       VALUES (?, 'turo', ?, '2026-11-01 10:00 AM', '2026-11-03 3:30 PM', '2026-11-01', '2026-11-03', 'Completed', 1, ?, ?)`
    )
    .bind(carId, `W9-${carId}`, cents, cents)
    .run();
}

async function insertOwnerPayout(env: PortalEnv, ownerId: number, carId: number, paidDate: string, cents: number) {
  await requireDb(env)
    .prepare(
      `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by, owner_id)
       VALUES (?, ?, ?, ?, 'seed', 1, ?)`
    )
    .bind(carId, paidDate.slice(0, 7), paidDate, cents, ownerId)
    .run();
}

async function putW9OnFile(env: PortalEnv, accountId: number) {
  await requireDb(env)
    .prepare(
      `INSERT INTO w9_forms (account_id, key_version, payload_iv, payload_ciphertext, tin_type, tin_last4, submitted_at, updated_at)
       VALUES (?, 1, 'iv', 'cipher', 'ssn', '3456', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
    )
    .bind(accountId)
    .run();
}

async function addManager(env: PortalEnv, accountId: number, name: string): Promise<number> {
  const result = await requireDb(env)
    .prepare(`INSERT INTO managers (name, created_by, account_id) VALUES (?, 1, ?)`)
    .bind(name, accountId)
    .run();
  const id = Number(result.meta.last_row_id);
  await requireDb(env)
    .prepare(`INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by) VALUES (?, 2500, '2026-01-01', 1)`)
    .bind(id)
    .run();
  return id;
}

async function team(env: PortalEnv, token: string, method: string, path: string, body?: unknown) {
  const headers = new Headers({ authorization: `Bearer ${token}`, "x-agent-name": "W9 gate test" });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null, text };
}

describe("W-9 banner markup", () => {
  test("required banner cannot be closed and links to the W-9 form", () => {
    const html = renderToStaticMarkup(
      createElement(W9GateBannerView, {
        status: { banner: "required", submitPath: "/owner/account/#w9", ytdPayoutsCents: 60000, year: 2026 },
      })
    );
    assert.match(html, /We need your W-9 before we can send more payouts\. It(?:'|&#x27;)s required for your 1099\./);
    assert.match(html, /Submit W-9/);
    assert.match(html, /href="\/owner\/account\/#w9"/);
    assert.doesNotMatch(html, /Dismiss/);
    assert.match(html, /data-w9-gate-banner="required"/);
  });

  test("heads-up banner can be dismissed", () => {
    const html = renderToStaticMarkup(
      createElement(W9GateBannerView, {
        status: { banner: "heads_up", submitPath: "/manager/#w9", ytdPayoutsCents: 50000, year: 2026 },
      })
    );
    assert.match(html, /Dismiss/);
    assert.match(html, /data-w9-gate-banner="heads_up"/);
  });
});

describe("owner W-9 gate", () => {
  test("under $600 records; at and over $600 without a W-9 is 409 w9_required; due is unchanged", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Gate Owner", OWNER_EMAIL);
    const carId = await addCar(admin, ownerId, 1);
    await addIncome(admin, carId, 200_000);

    const under = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 59_999,
    });
    assert.equal(under.status, 201, under.text);

    const before = await call(admin, "GET", `/api/portal/admin/owners/${ownerId}/fleet-statement?month=2026-11`);
    const dueBefore = before.data?.amountDueCents;
    assert.equal(before.data?.w9Required, true);
    assert.equal(before.data?.ytdPayoutsCents, 59_999);

    const at = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-02",
      amountCents: 1,
    });
    assert.equal(at.status, 409, at.text);
    assert.equal(at.data?.error, "w9_required");
    assert.equal(at.data?.ytdPayoutsCents, 59_999);
    assert.match(String(at.data?.reason), /\$599\.99/);

    const after = await call(admin, "GET", `/api/portal/admin/owners/${ownerId}/fleet-statement?month=2026-11`);
    assert.equal(after.data?.amountDueCents, dueBefore);

    const ownerGate = await call(envFor(OWNER_EMAIL, requireDb(admin)), "GET", "/api/portal/w9-gate");
    assert.equal(ownerGate.status, 200, ownerGate.text);
    assert.equal(ownerGate.data?.banner, "required");
    assert.equal(ownerGate.data?.w9OnFile, false);
  });

  test("crossing $600 with the next payout is blocked; W-9 on file lets it through", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Cross Owner", "cross.owner@example.test");
    const carId = await addCar(admin, ownerId, 2);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 50_000);

    const crossing = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-03",
      amountCents: 10_000,
    });
    assert.equal(crossing.status, 409, crossing.text);
    assert.equal(crossing.data?.error, "w9_required");

    await putW9OnFile(admin, ownerId);
    const ok = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-03",
      amountCents: 10_000,
    });
    assert.equal(ok.status, 201, ok.text);
    const gate = await call(envFor("cross.owner@example.test", requireDb(admin)), "GET", "/api/portal/w9-gate");
    assert.equal(gate.data?.banner, "none");
    assert.equal(gate.data?.w9OnFile, true);
  });

  test("January 1 resets YTD so a prior-year $600 does not hold the new year", async () => {
    unfreezeClock();
    freezeClock("2027-01-02T17:00:00.000Z");
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Year Owner", "year.owner@example.test");
    const carId = await addCar(admin, ownerId, 3);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-31", 60_000);

    const gate = await call(envFor("year.owner@example.test", requireDb(admin)), "GET", "/api/portal/w9-gate");
    assert.equal(gate.data?.year, 2027);
    assert.equal(gate.data?.ytdPayoutsCents, 0);

    const paid = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-12",
      paidDate: "2027-01-02",
      amountCents: 10_000,
    });
    assert.equal(paid.status, 201, paid.text);
    unfreezeClock();
    freezeClock();
  });

  test("admin override needs a reason, records the payout, and logs the override", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Override Owner", "override.owner@example.test");
    const carId = await addCar(admin, ownerId, 4);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 60_000);

    const missing = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-04",
      amountCents: 1_000,
      w9Override: true,
    });
    assert.equal(missing.status, 400, missing.text);

    const paid = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-04",
      amountCents: 1_000,
      w9Override: true,
      w9OverrideReason: "Paper W-9 received in the office",
    });
    assert.equal(paid.status, 201, paid.text);
    const log = await requireDb(admin)
      .prepare(`SELECT reason, amount_cents, ytd_before_cents, payee_kind FROM w9_payout_overrides WHERE payee_id = ?`)
      .bind(ownerId)
      .first<{ reason: string; amount_cents: number; ytd_before_cents: number; payee_kind: string }>();
    assert.equal(log?.reason, "Paper W-9 received in the office");
    assert.equal(Number(log?.amount_cents), 1_000);
    assert.equal(Number(log?.ytd_before_cents), 60_000);
    assert.equal(log?.payee_kind, "owner");
  });
});

describe("manager W-9 gate", () => {
  test("manager at $600 without a W-9 sees the banner and payout recording is blocked", async () => {
    const admin = envFor(PANAMERICA);
    const accountId = await addOwner(admin, "Gate Manager", MANAGER_EMAIL);
    const managerId = await addManager(admin, accountId, "Gate Manager");
    await requireDb(admin)
      .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, '2026-12-01', 60000, 'seed', 1)`)
      .bind(managerId)
      .run();

    const gate = await call(envFor(MANAGER_EMAIL, requireDb(admin)), "GET", "/api/portal/w9-gate");
    assert.equal(gate.status, 200, gate.text);
    assert.equal(gate.data?.banner, "required");
    assert.equal(gate.data?.submitPath, "/manager/#w9");

    const dueBefore = await call(admin, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-12`);
    assert.equal(dueBefore.data?.w9Required, true);
    const owed = (dueBefore.data?.summary as { owedCents: number }).owedCents;

    const blocked = await call(admin, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-12-10",
      amountCents: 100,
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.data?.error, "w9_required");
    assert.equal(blocked.data?.ytdPayoutsCents, 60_000);

    const dueAfter = await call(admin, "GET", `/api/portal/admin/managers/${managerId}/ledger?month=2026-12`);
    assert.equal((dueAfter.data?.summary as { owedCents: number }).owedCents, owed);

    const list = await call(admin, "GET", "/api/portal/admin/managers?month=2026-12");
    const row = (list.data?.managers as { id: number; w9Required: boolean }[]).find((item) => item.id === managerId);
    assert.equal(row?.w9Required, true);
  });
});

describe("team API W-9 fields and payout hold", () => {
  test("owner and manager reads expose w9_required and ytd_payouts; team payout POST is blocked", async () => {
    resetTeamRateLimit();
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Team Owner", "team.owner@example.test");
    const carId = await addCar(admin, ownerId, 5);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 60_000);

    const profile = await team(admin, FULL, "GET", `/owners/${ownerId}`);
    assert.equal(profile.status, 200, profile.text);
    assert.equal((profile.data?.owner as { w9_required: boolean }).w9_required, true);
    assert.equal((profile.data?.owner as { ytd_payouts: number }).ytd_payouts, 60_000);
    assert.doesNotMatch(profile.text, /"tin"|"ssn"|payload|tinLast4|tinMasked/i);

    const statement = await team(admin, OPS, "GET", `/owners/${ownerId}/fleet-statement?month=2026-11`);
    assert.equal(statement.status, 200, statement.text);
    assert.equal(statement.data?.w9_required, true);
    assert.equal(statement.data?.ytd_payouts, 60_000);
    const due = statement.data?.amountDueCents;

    const blocked = await team(admin, OPS, "POST", `/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-05",
      amountCents: 100,
      reference: "XM-W9-BLOCK",
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.data?.error, "w9_required");

    const after = await team(admin, OPS, "GET", `/owners/${ownerId}/fleet-statement?month=2026-11`);
    assert.equal(after.data?.amountDueCents, due);

    const accountId = await addOwner(admin, "Team Manager", "team.manager@example.test");
    const managerId = await addManager(admin, accountId, "Team Manager");
    await requireDb(admin)
      .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, created_by) VALUES (?, '2026-12-01', 60000, 1)`)
      .bind(managerId)
      .run();
    const managerRead = await team(admin, FULL, "GET", `/managers/${managerId}`);
    assert.equal(managerRead.status, 200, managerRead.text);
    assert.equal((managerRead.data?.manager as { w9_required: boolean }).w9_required, true);
    assert.equal((managerRead.data?.manager as { ytd_payouts: number }).ytd_payouts, 60_000);
    const managerDue = await team(admin, FULL, "GET", `/managers/${managerId}/payout-due`);
    assert.equal(managerDue.data?.w9_required, true);
    assert.equal(managerDue.data?.ytd_payouts, 60_000);
  });
});

describe("W-9 gate uses the current ET year as well as the paid-date year", () => {
  test("owner payout dated in another year is still held by the current year's $600", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Date Owner", "date.owner@example.test");
    const carId = await addCar(admin, ownerId, 6);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 60_000);
    for (const paidDate of ["2025-12-10", "2027-01-05"]) {
      const blocked = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
        periodMonth: "2026-11",
        paidDate,
        amountCents: 5_000,
      });
      assert.equal(blocked.status, 409, `${paidDate}: ${blocked.text}`);
      assert.equal(blocked.data?.error, "w9_required");
      assert.equal(blocked.data?.year, 2026);
    }
  });

  test("team payout token cannot skip the hold with another year's paid date or override", async () => {
    resetTeamRateLimit();
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Date Team", "date.team@example.test");
    const carId = await addCar(admin, ownerId, 7);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 60_000);
    const blocked = await team(admin, OPS, "POST", `/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2025-12-10",
      amountCents: 100,
      reference: "XM-W9-BACKDATE",
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.data?.error, "w9_required");
    const override = await team(admin, OPS, "POST", `/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-10",
      amountCents: 100,
      reference: "XM-W9-OVERRIDE",
      w9Override: true,
      w9OverrideReason: "Team tried to override",
    });
    assert.equal(override.status, 400, override.text);
  });

  test("in January, a payout back-dated into last year is held when this year is already at $600", async () => {
    unfreezeClock();
    freezeClock("2027-01-15T17:00:00.000Z");
    const admin = envFor(PANAMERICA);
    const accountId = await addOwner(admin, "Jan Manager", "jan.manager@example.test");
    const managerId = await addManager(admin, accountId, "Jan Manager");
    await requireDb(admin)
      .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, '2027-01-10', 60000, 'seed', 1)`)
      .bind(managerId)
      .run();
    const blocked = await call(admin, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-12-20",
      amountCents: 100,
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.data?.error, "w9_required");
    assert.equal(blocked.data?.year, 2027);
    unfreezeClock();
    freezeClock();
  });

  test("January 1 boundary is midnight ET, not midnight UTC", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Boundary Owner", "boundary.owner@example.test");
    const carId = await addCar(admin, ownerId, 8);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-31", 60_000);
    const owner = envFor("boundary.owner@example.test", requireDb(admin));

    unfreezeClock();
    freezeClock("2027-01-01T04:30:00.000Z"); // 2026-12-31 23:30 ET
    const before = await call(owner, "GET", "/api/portal/w9-gate");
    assert.equal(before.data?.year, 2026);
    assert.equal(before.data?.ytdPayoutsCents, 60_000);

    unfreezeClock();
    freezeClock("2027-01-01T05:30:00.000Z"); // 2027-01-01 00:30 ET
    const after = await call(owner, "GET", "/api/portal/w9-gate");
    assert.equal(after.data?.year, 2027);
    assert.equal(after.data?.ytdPayoutsCents, 0);
    unfreezeClock();
    freezeClock();
  });
});

describe("W-9 override log is atomic with the payout", () => {
  async function count(env: PortalEnv, sql: string, id: number): Promise<number> {
    const row = await requireDb(env).prepare(sql).bind(id).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  const ownerPayouts = `SELECT COUNT(*) AS n FROM payouts WHERE owner_id = ?`;
  const managerPayouts = `SELECT COUNT(*) AS n FROM manager_payouts WHERE manager_id = ?`;
  const logs = `SELECT COUNT(*) AS n FROM w9_payout_overrides WHERE payee_id = ? AND payee_kind = ?`;
  async function logCount(env: PortalEnv, kind: "owner" | "manager", id: number): Promise<number> {
    const row = await requireDb(env).prepare(logs).bind(id, kind).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  async function failLogInserts(env: PortalEnv) {
    await requireDb(env)
      .prepare(
        `CREATE TRIGGER zz_fail_w9_override_log BEFORE INSERT ON w9_payout_overrides
         BEGIN SELECT RAISE(ABORT, 'forced log failure'); END`
      )
      .run();
  }

  test("owner override writes the payout and its log row together, linked by payout id", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Atomic Owner", "atomic.owner@example.test");
    const carId = await addCar(admin, ownerId, 9);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 60_000);
    const paid = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-06",
      amountCents: 2_000,
      w9Override: true,
      w9OverrideReason: "Paper W-9 received in the office",
    });
    assert.equal(paid.status, 201, paid.text);
    const payoutId = (paid.data?.payout as { id: number }).id;
    const log = await requireDb(admin)
      .prepare(`SELECT payout_id, payout_kind, amount_cents, created_by FROM w9_payout_overrides WHERE payee_kind = 'owner' AND payee_id = ?`)
      .bind(ownerId)
      .first<{ payout_id: number; payout_kind: string; amount_cents: number; created_by: number }>();
    assert.equal(Number(log?.payout_id), payoutId);
    assert.equal(log?.payout_kind, "owner");
    assert.equal(Number(log?.amount_cents), 2_000);
    assert.equal(await count(admin, ownerPayouts, ownerId), 2);
  });

  test("owner override saves no payout when the log insert fails", async () => {
    const admin = envFor(PANAMERICA);
    const ownerId = await addOwner(admin, "Atomic Owner Fail", "atomic.owner.fail@example.test");
    const carId = await addCar(admin, ownerId, 10);
    await addIncome(admin, carId, 200_000);
    await insertOwnerPayout(admin, ownerId, carId, "2026-12-01", 60_000);
    await failLogInserts(admin);
    const failed = await call(admin, "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-06",
      amountCents: 2_000,
      w9Override: true,
      w9OverrideReason: "Paper W-9 received in the office",
    });
    assert.notEqual(failed.status, 201, failed.text);
    assert.equal(await count(admin, ownerPayouts, ownerId), 1);
    assert.equal(await logCount(admin, "owner", ownerId), 0);
  });

  test("manager override writes both, and saves no payout when the log insert fails", async () => {
    const admin = envFor(PANAMERICA);
    const accountId = await addOwner(admin, "Atomic Manager", "atomic.manager@example.test");
    const managerId = await addManager(admin, accountId, "Atomic Manager");
    await requireDb(admin)
      .prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, '2026-12-01', 60000, 'seed', 1)`)
      .bind(managerId)
      .run();
    const paid = await call(admin, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-12-07",
      amountCents: 1_500,
      w9Override: true,
      w9OverrideReason: "Paper W-9 received in the office",
    });
    assert.equal(paid.status, 201, paid.text);
    const payoutId = (paid.data?.payout as { id: number }).id;
    const log = await requireDb(admin)
      .prepare(`SELECT payout_id, payout_kind FROM w9_payout_overrides WHERE payee_kind = 'manager' AND payee_id = ?`)
      .bind(managerId)
      .first<{ payout_id: number; payout_kind: string }>();
    assert.equal(Number(log?.payout_id), payoutId);
    assert.equal(log?.payout_kind, "manager");
    assert.equal(await count(admin, managerPayouts, managerId), 2);

    await failLogInserts(admin);
    const failed = await call(admin, "POST", `/api/portal/admin/managers/${managerId}/payouts`, {
      date: "2026-12-08",
      amountCents: 1_500,
      w9Override: true,
      w9OverrideReason: "Paper W-9 received in the office",
    });
    assert.notEqual(failed.status, 201, failed.text);
    assert.equal(await count(admin, managerPayouts, managerId), 2);
    assert.equal(await logCount(admin, "manager", managerId), 1);
  });
});
