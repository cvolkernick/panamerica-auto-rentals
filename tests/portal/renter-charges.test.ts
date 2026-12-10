/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
// Renter charges ledger (migration 0031). Synthetic data only: made-up renter names, booking ids and cards.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import {
  containsPan,
  deriveStatus,
  isSunpassTxnId,
  looksLikePan,
  parseChargeCreate,
} from "../../lib/portal/renter-charges";
import { expenseTokenRenterChargeAllowed, resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call } from "./support";
import { ADMIN, as, DUAL, MGR_ONLY, OWNER_A, seed, type Fixture } from "./owner-analytics-fixture";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const ADMIN_PATH = "/api/portal/admin/renter-charges";

function teamEnv(fx: Fixture): PortalEnv {
  return {
    ...fx.env,
    PORTAL_DEV_AUTH: undefined,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
  };
}

async function team(env: PortalEnv, token: string | null, method: string, path: string, body?: unknown) {
  const headers = new Headers({ "x-agent-name": "Helm test" });
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await handlePortal(
    new Request("http://127.0.0.1/api/portal/team" + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

function anon(fx: Fixture): PortalEnv {
  return { ...fx.env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined };
}

function charge(carId: number, extra: Record<string, unknown> = {}) {
  return {
    renter: "Test Renter One",
    platform: "wheelbase",
    bookingId: "TESTBOOK-1",
    carId,
    type: "toll",
    description: "Toll plaza charges during the rental",
    amountCents: 600,
    taxCents: 69,
    evidence: { tolls: [{ date: "2026-11-21", time: "19:35", plaza: "Test Plaza", amountCents: 200 }] },
    ...extra,
  };
}

function attempt(extra: Record<string, unknown> = {}) {
  return {
    attemptedAt: "2026-12-09T21:50:00-05:00",
    cardBrand: "visa",
    cardLast4: "0000",
    amountCents: 669,
    result: "success",
    ...extra,
  };
}

beforeEach(() => resetTeamRateLimit());

describe("renter charges: who may call the API", () => {
  test("admin gets 200; owner, manager and dual-role non-admin sessions get 403 not_admin; anon gets 401", async () => {
    const fx = await seed();
    const ok = await call(as(fx, ADMIN), "GET", ADMIN_PATH);
    assert.equal(ok.status, 200, ok.text);
    for (const email of [OWNER_A, MGR_ONLY, DUAL]) {
      for (const [method, path, body] of [
        ["GET", ADMIN_PATH, undefined],
        ["POST", ADMIN_PATH, charge(fx.ids.carA1)],
        ["GET", ADMIN_PATH + "/1", undefined],
        ["PATCH", ADMIN_PATH + "/1", { status: "waived" }],
        ["POST", ADMIN_PATH + "/1/attempts", attempt()],
      ] as const) {
        const denied = await call(as(fx, email), method, path, body);
        assert.equal(denied.status, 403, email + " " + method + " " + path + ": " + denied.text);
        assert.deepEqual(denied.data, { error: "forbidden", reason: "not_admin" });
      }
    }
    for (const [method, path] of [["GET", ADMIN_PATH], ["POST", ADMIN_PATH], ["GET", ADMIN_PATH + "/1"]] as const) {
      const denied = await call(anon(fx), method, path, method === "POST" ? charge(fx.ids.carA1) : undefined);
      assert.equal(denied.status, 401, method + " " + path + ": " + denied.text);
    }
    const rows = await fx.db.prepare("SELECT COUNT(*) AS n FROM renter_charges").bind().first<{ n: number }>();
    assert.equal(Number(rows?.n), 0, "no refused call wrote anything");
  });

  test("an owner of the charged car still cannot read its charges", async () => {
    const fx = await seed();
    const created = await call(as(fx, ADMIN), "POST", ADMIN_PATH, charge(fx.ids.carA1));
    assert.equal(created.status, 201, created.text);
    const denied = await call(as(fx, OWNER_A), "GET", ADMIN_PATH + "?carId=" + fx.ids.carA1);
    assert.equal(denied.status, 403);
    assert.equal(denied.text.includes("Test Renter One"), false);
  });

  test("team API: read and payout tokens get 403 on renter-charge routes; no token 401", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    const ok = await team(env, FULL, "GET", "/renter-charges");
    assert.equal(ok.status, 200, ok.text);
    for (const token of [READ]) {
      for (const [method, path, body] of [
        ["GET", "/renter-charges", undefined],
        ["POST", "/renter-charges", charge(fx.ids.carA1)],
        ["POST", "/renter-charges/1/attempts", attempt()],
      ] as const) {
        const denied = await team(env, token, method, path, body);
        assert.equal(denied.status, 403, method + " " + path + ": " + denied.text);
        if (!(token === READ && method !== "GET")) assert.equal(denied.data?.reason, "renter_charges_scope");
      }
    }
    const payout = await team(env, PAYOUT, "GET", "/renter-charges");
    assert.equal(payout.status, 403);
    assert.equal(payout.data?.reason, "payout_token_scope");
    const none = await team(env, null, "GET", "/renter-charges");
    assert.equal(none.status, 401);
    const wrong = await team(env, "x".repeat(40), "GET", "/renter-charges");
    assert.equal(wrong.status, 401);
  });

  test("expense token: create, log attempt and read work; waive/reopen is 403 renter_charge_status_scope and changes nothing", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    const created = await team(env, EXPENSE, "POST", "/renter-charges", charge(fx.ids.carA1));
    assert.equal(created.status, 201, created.text);
    const id = created.data!.charge.id;
    assert.equal(created.data!.charge.status, "open");

    const declined = await team(env, EXPENSE, "POST", "/renter-charges/" + id + "/attempts", attempt({ result: "declined" }));
    assert.equal(declined.status, 201, declined.text);
    assert.equal(declined.data!.charge.status, "failed");

    for (const path of ["/renter-charges", "/renter-charges?status=failed", "/renter-charges/" + id, "/renter-charges/" + id + "/attempts"]) {
      const read = await team(env, EXPENSE, "GET", path);
      assert.equal(read.status, 200, path + ": " + read.text);
    }

    for (const status of ["waived", "open"]) {
      const denied = await team(env, EXPENSE, "PATCH", "/renter-charges/" + id, { status, note: "x" });
      assert.equal(denied.status, 403, status + ": " + denied.text);
      assert.equal(denied.data?.reason, "renter_charge_status_scope");
    }
    const after = await team(env, FULL, "GET", "/renter-charges/" + id);
    assert.equal(after.data!.charge.status, "failed", "the refused waive changed nothing");
    const waived = await team(env, FULL, "PATCH", "/renter-charges/" + id, { status: "waived" });
    assert.equal(waived.status, 200, "full token still waives: " + waived.text);
  });

  test("read and payout tokens get 403 on every renter-charge route, status changes included", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    const created = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1));
    const id = created.data!.charge.id;
    const routes = [
      ["GET", "/renter-charges", undefined],
      ["POST", "/renter-charges", charge(fx.ids.carA1)],
      ["GET", "/renter-charges/" + id, undefined],
      ["PATCH", "/renter-charges/" + id, { status: "waived" }],
      ["GET", "/renter-charges/" + id + "/attempts", undefined],
      ["POST", "/renter-charges/" + id + "/attempts", attempt()],
    ] as const;
    for (const token of [READ, PAYOUT]) {
      for (const [method, path, body] of routes) {
        const denied = await team(env, token, method, path, body);
        assert.equal(denied.status, 403, token.slice(-6) + " " + method + " " + path + ": " + denied.text);
      }
    }
    const counts = await fx.db
      .prepare("SELECT (SELECT COUNT(*) FROM renter_charges) AS c, (SELECT COUNT(*) FROM renter_charge_attempts) AS a")
      .bind()
      .first<{ c: number; a: number }>();
    assert.deepEqual([Number(counts?.c), Number(counts?.a)], [1, 0]);
  });

  test("expenseTokenRenterChargeAllowed: create, log attempt and reads only", () => {
    for (const [m, p] of [["GET", "/renter-charges"], ["GET", "/renter-charges/3"], ["GET", "/renter-charges/3/attempts"], ["POST", "/renter-charges"], ["POST", "/renter-charges/3/attempts"]]) {
      assert.equal(expenseTokenRenterChargeAllowed(m, p), true, m + " " + p);
    }
    for (const [m, p] of [["PATCH", "/renter-charges/3"], ["DELETE", "/renter-charges/3"], ["POST", "/renter-charges/3"], ["PUT", "/renter-charges"], ["GET", "/renter-charges/3/other"], ["GET", "/renter-chargesx"]]) {
      assert.equal(expenseTokenRenterChargeAllowed(m, p), false, m + " " + p);
    }
  });

  test("a team token never opens the admin route, and a session never opens the team route", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    const response = await handlePortal(
      new Request("http://127.0.0.1" + ADMIN_PATH, { headers: { authorization: "Bearer " + FULL, "x-agent-name": "Helm test" } }),
      env
    );
    assert.equal(response.status, 401);
    const viaSession = await call(as(fx, ADMIN), "GET", "/api/portal/team/renter-charges");
    assert.equal(viaSession.status, 404, "team API is disabled without PORTAL_TEAM_TOKEN; a cookie session never reaches it");
  });
});

describe("renter charges: create, attempts, status, totals", () => {
  test("Helm logs a charge, a decline, a partial success and the rest; status follows the attempts", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    const created = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1, { type: "fuel", amountCents: 3500, taxCents: 403 }));
    assert.equal(created.status, 201, created.text);
    const c = created.data!.charge;
    assert.equal(c.status, "open");
    assert.equal(c.totalCents, 3903);
    assert.equal(c.balanceCents, 3903);
    assert.equal(c.createdBy, "Helm test");
    assert.equal(c.car.licensePlate, undefined, "the team view has no plate");
    const id = c.id;

    const declined = await team(env, FULL, "POST", "/renter-charges/" + id + "/attempts", attempt({ amountCents: 3903, result: "declined", error: "Insufficient funds", attemptedAt: "2026-12-09T21:50:00-05:00" }));
    assert.equal(declined.status, 201, declined.text);
    assert.equal(declined.data!.charge.status, "failed");

    const partial = await team(env, FULL, "POST", "/renter-charges/" + id + "/attempts", attempt({ amountCents: 903, cardBrand: "mastercard", cardLast4: "1111", attemptedAt: "2026-12-09T22:05:00-05:00" }));
    assert.equal(partial.status, 201, partial.text);
    assert.equal(partial.data!.charge.status, "open");
    assert.equal(partial.data!.charge.paidCents, 903);
    assert.equal(partial.data!.charge.balanceCents, 3000);

    const over = await team(env, FULL, "POST", "/renter-charges/" + id + "/attempts", attempt({ amountCents: 3001, attemptedAt: "2026-12-09T22:30:00-05:00" }));
    assert.equal(over.status, 422, over.text);
    assert.equal(over.data?.reason, "amount_exceeds_balance");
    assert.equal(over.data?.balanceCents, 3000);

    const rest = await team(env, FULL, "POST", "/renter-charges/" + id + "/attempts", attempt({ amountCents: 3000, attemptedAt: "2026-12-09T22:30:00-05:00" }));
    assert.equal(rest.status, 201, rest.text);
    assert.equal(rest.data!.charge.status, "paid");
    assert.equal(rest.data!.charge.balanceCents, 0);
    assert.equal(rest.data!.attempts.length, 3);
    assert.deepEqual(Object.keys(rest.data!.attempts[0]).sort(), [
      "amountCents", "attemptedAt", "cardBrand", "cardLast4", "chargeId", "createdAt", "createdBy", "error", "id", "result",
    ]);

    const more = await team(env, FULL, "POST", "/renter-charges/" + id + "/attempts", attempt({ amountCents: 100 }));
    assert.equal(more.status, 409);
    assert.equal(more.data?.reason, "charge_paid");

    const detail = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "/" + id);
    assert.equal(detail.status, 200);
    assert.equal((detail.data as any).attempts.length, 3);
    assert.equal(typeof (detail.data as any).charge.car.licensePlate, "string", "admin view shows the plate");
  });

  test("waive and reopen; paid and failed cannot be set by hand; no attempts on a waived charge", async () => {
    const fx = await seed();
    const created = await call(as(fx, ADMIN), "POST", ADMIN_PATH, charge(fx.ids.carA1));
    const id = (created.data as any).charge.id;
    const paid = await call(as(fx, ADMIN), "PATCH", ADMIN_PATH + "/" + id, { status: "paid" });
    assert.equal(paid.status, 400);
    const reopen = await call(as(fx, ADMIN), "PATCH", ADMIN_PATH + "/" + id, { status: "open" });
    assert.equal(reopen.status, 409);
    const waived = await call(as(fx, ADMIN), "PATCH", ADMIN_PATH + "/" + id, { status: "waived", note: "Goodwill" });
    assert.equal(waived.status, 200, waived.text);
    assert.equal((waived.data as any).charge.status, "waived");
    assert.equal((waived.data as any).charge.balanceCents, 0);
    assert.equal((waived.data as any).charge.updatedBy, "admin:" + fx.ids.adminId);
    const blocked = await call(as(fx, ADMIN), "POST", ADMIN_PATH + "/" + id + "/attempts", attempt());
    assert.equal(blocked.status, 409);
    assert.equal((blocked.data as any).reason, "charge_waived");
    const back = await call(as(fx, ADMIN), "PATCH", ADMIN_PATH + "/" + id, { status: "open" });
    assert.equal((back.data as any).charge.status, "open");
  });

  test("list filters by renter, car, booking and status, with totals of paid versus open", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    const a = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1));
    const b = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carB1, { renter: "Other Person", bookingId: "TESTBOOK-2", type: "fee", amountCents: 1000, taxCents: 0 }));
    await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1, { renter: "Direct Renter", platform: "direct", bookingId: null, amountCents: 250, taxCents: 0 }));
    await team(env, FULL, "POST", "/renter-charges/" + a.data!.charge.id + "/attempts", attempt());
    await team(env, FULL, "POST", "/renter-charges/" + b.data!.charge.id + "/attempts", attempt({ amountCents: 400 }));

    const all = await call(as(fx, ADMIN), "GET", ADMIN_PATH);
    const totals = (all.data as any).totals;
    assert.equal(totals.count, 3);
    assert.equal(totals.totalCents, 669 + 1000 + 250);
    assert.equal(totals.paidCents, 669 + 400);
    assert.equal(totals.openCents, 600 + 250);
    assert.deepEqual(totals.byStatus, { open: 2, paid: 1, waived: 0, failed: 0 });

    const byRenter = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "?renter=other");
    assert.deepEqual((byRenter.data as any).charges.map((c: any) => c.renter), ["Other Person"]);
    const byCar = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "?carId=" + fx.ids.carA1);
    assert.equal((byCar.data as any).charges.length, 2);
    const byBooking = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "?booking=TESTBOOK-2");
    assert.equal((byBooking.data as any).charges.length, 1);
    const byStatus = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "?status=paid");
    assert.equal((byStatus.data as any).charges.length, 1);
    const likeWildcard = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "?renter=%25");
    assert.equal((likeWildcard.data as any).charges.length, 0, "% is a literal, not a wildcard");
    const bad = await call(as(fx, ADMIN), "GET", ADMIN_PATH + "?status=nope");
    assert.equal(bad.status, 400);
  });

  test("validation: booking id needed off-direct, car must exist, card last 4 exactly 4 digits, no extra card fields", async () => {
    const fx = await seed();
    const noBooking = await call(as(fx, ADMIN), "POST", ADMIN_PATH, charge(fx.ids.carA1, { bookingId: null }));
    assert.equal(noBooking.status, 400);
    const noCar = await call(as(fx, ADMIN), "POST", ADMIN_PATH, charge(999999));
    assert.equal(noCar.status, 404);
    const created = await call(as(fx, ADMIN), "POST", ADMIN_PATH, charge(fx.ids.carA1));
    const id = (created.data as any).charge.id;
    for (const bad of [{ cardLast4: "123" }, { cardLast4: "12345" }, { cardLast4: "12a4" }, { cardLast4: 1234 }, { cvv: "123" }, { expiry: "12/29" }, { cardBrand: "diners" }, { result: "maybe" }, { amountCents: 0 }]) {
      const response = await call(as(fx, ADMIN), "POST", ADMIN_PATH + "/" + id + "/attempts", attempt(bad));
      assert.equal(response.status, 400, JSON.stringify(bad) + ": " + response.text);
    }
    const rows = await fx.db.prepare("SELECT COUNT(*) AS n FROM renter_charge_attempts").bind().first<{ n: number }>();
    assert.equal(Number(rows?.n), 0);
  });
});

describe("renter charges: full card numbers are refused everywhere", () => {
  const PAN = "4111111111111111";
  test("looksLikePan catches 13 to 19 digits, with spaces or dashes; leaves booking ids, last 4 and dates alone", () => {
    for (const value of [PAN, "4111 1111 1111 1111", "4111-1111-1111-1111", "card 5500000000004 ok", "1234567890123456789"]) {
      assert.equal(looksLikePan(value), true, value);
    }
    for (const value of ["90000001", "0000", "2026-12-09", "000111222333", "2026-12-09T21:50:00-05:00", "$39.03"]) {
      assert.equal(looksLikePan(value), false, value);
    }
    assert.equal(containsPan({ a: [{ b: "x " + PAN }] }), true);
    assert.equal(containsPan({ n: 4111111111111111 }), true);
  });

  test("a PAN in any charge field, the evidence JSON or an attempt is refused with 400 and nothing is written", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    for (const extra of [
      { renter: "Renter " + PAN },
      { bookingId: PAN },
      { description: "Card " + PAN.slice(0, 4) + " " + PAN.slice(4, 8) + " " + PAN.slice(8, 12) + " " + PAN.slice(12) },
      { evidence: { screenshots: ["shot.png"], note: "paid with " + PAN } },
      { evidence: { tolls: [{ transactionId: PAN }] } },
    ]) {
      const response = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1, extra));
      assert.equal(response.status, 400, JSON.stringify(extra) + ": " + response.text);
    }
    const created = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1));
    const id = created.data!.charge.id;
    for (const extra of [{ cardLast4: PAN }, { error: "declined for " + PAN }]) {
      const response = await team(env, FULL, "POST", "/renter-charges/" + id + "/attempts", attempt(extra));
      assert.equal(response.status, 400, JSON.stringify(extra));
    }
    const waive = await team(env, FULL, "PATCH", "/renter-charges/" + id, { status: "waived", note: "card " + PAN });
    assert.equal(waive.status, 400);
    const counts = await fx.db
      .prepare("SELECT (SELECT COUNT(*) FROM renter_charges) AS c, (SELECT COUNT(*) FROM renter_charge_attempts) AS a")
      .bind()
      .first<{ c: number; a: number }>();
    assert.deepEqual([Number(counts?.c), Number(counts?.a)], [1, 0]);
  });

  test("the D1 schema itself refuses a bad last 4 and has no other card column", async () => {
    const db = createMemoryD1();
    const columns = (await db.prepare("SELECT name FROM pragma_table_info('renter_charge_attempts')").bind().all<{ name: string }>()).results.map((r) => r.name);
    assert.deepEqual(columns.sort(), ["amount_cents", "attempted_at", "card_brand", "card_last4", "charge_id", "created_at", "created_by", "error", "id", "result"]);
    await db.prepare("INSERT INTO owners (name, email, is_admin) VALUES ('Fake', 'fake@example.test', 0)").bind().run();
    await db.prepare("INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (1, 2020, 'Make', 'Model', 'Red', 'TEST-1', 'TESTVIN0000000001')").bind().run();
    await db.prepare("INSERT INTO renter_charges (renter, platform, booking_id, car_id, type, description, amount_cents, created_by) VALUES ('R', 'turo', 'B1', 1, 'toll', 'd', 100, 't')").bind().run();
    await assert.rejects(
      db.prepare("INSERT INTO renter_charge_attempts (charge_id, attempted_at, card_brand, card_last4, amount_cents, result, created_by) VALUES (1, '2026-12-09T10:00:00.000Z', 'visa', '41111', 100, 'success', 't')").bind().run(),
      /CHECK constraint failed/
    );
  });
});

describe("renter charges: SunPass transaction id exemption (top-level evidence.sunpass_txn_id only)", () => {
  const LONG_ID = "1234567890123456"; // 16 digits: looks like a card number to the guard

  test("isSunpassTxnId: digits-only text of 1 to 24 digits, or a non-empty list of those", () => {
    for (const ok of ["1", LONG_ID, "000000000000000000000001", ["111111111111111", "2222222222222222"]]) {
      assert.equal(isSunpassTxnId(ok), true, JSON.stringify(ok));
    }
    for (const bad of [
      "",
      "1234 5678 9012 3456",
      "1234-5678-9012-3456",
      "TXN123456789012345",
      "1".repeat(25),
      1234567890123456,
      [],
      [LONG_ID, 12],
      [{ id: LONG_ID }],
      null,
      { id: LONG_ID },
    ]) {
      assert.equal(isSunpassTxnId(bad), false, JSON.stringify(bad));
    }
  });

  test("a long numeric sunpass_txn_id in the evidence is accepted and stored", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    for (const sunpass of [LONG_ID, [LONG_ID, "987654321098765"]]) {
      const response = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1, { evidence: { sunpass_txn_id: sunpass } }));
      assert.equal(response.status, 201, JSON.stringify(sunpass) + ": " + response.text);
      assert.deepEqual(response.data!.charge.evidence.sunpass_txn_id, sunpass);
    }
  });

  test("the same digits under any other evidence key, nested, in the description or at the body top level are refused", async () => {
    const fx = await seed();
    const env = teamEnv(fx);
    for (const extra of [
      { evidence: { sunpassTransactionIds: [LONG_ID] } },
      { evidence: { sunpass_txn_ids: LONG_ID } },
      { evidence: { Sunpass_txn_id: LONG_ID } },
      { evidence: { tolls: [{ sunpass_txn_id: LONG_ID }] } },
      { evidence: { sunpass_txn_id: LONG_ID, note: "ref " + LONG_ID } },
      { description: "Toll txn " + LONG_ID },
      { sunpass_txn_id: LONG_ID },
    ]) {
      const response = await team(env, FULL, "POST", "/renter-charges", charge(fx.ids.carA1, extra));
      assert.equal(response.status, 400, JSON.stringify(extra) + ": " + response.text);
    }
    const counts = await fx.db.prepare("SELECT COUNT(*) AS n FROM renter_charges").bind().first<{ n: number }>();
    assert.equal(Number(counts?.n), 0);
  });

  test("a sunpass_txn_id with non-digits, the wrong type or too many digits is refused with a format message", () => {
    for (const bad of ["1234-5678-9012-3456", "TXN 123", "", "1".repeat(25), 1234567890123456, [], [LONG_ID, "12a"], null]) {
      const parsed = parseChargeCreate(charge(1, { evidence: { sunpass_txn_id: bad } }));
      assert.equal(parsed.ok, false, JSON.stringify(bad));
      if (!parsed.ok) assert.match(parsed.fields["evidence.sunpass_txn_id"] ?? "", /digits only/, JSON.stringify(bad));
    }
    assert.equal(parseChargeCreate(charge(1, { evidence: { sunpass_txn_id: LONG_ID } })).ok, true);
  });
});

describe("renter charges: status model", () => {
  test("deriveStatus", () => {
    assert.equal(deriveStatus("open", 1000, []), "open");
    assert.equal(deriveStatus("open", 1000, [{ amountCents: 1000, result: "declined" }]), "failed");
    assert.equal(deriveStatus("failed", 1000, [{ amountCents: 1000, result: "declined" }, { amountCents: 200, result: "success" }]), "open");
    assert.equal(deriveStatus("open", 1000, [{ amountCents: 200, result: "success" }, { amountCents: 800, result: "error" }]), "failed");
    assert.equal(deriveStatus("open", 1000, [{ amountCents: 1000, result: "success" }]), "paid");
    assert.equal(deriveStatus("waived", 1000, [{ amountCents: 1000, result: "success" }]), "waived");
  });

  test("before migration 0031 the routes answer 409 migration_pending", async () => {
    const fx = await seed();
    fx.db.exec("DROP TABLE renter_charge_attempts; DROP TABLE renter_charges;");
    const response = await call(as(fx, ADMIN), "GET", ADMIN_PATH);
    assert.equal(response.status, 409);
    assert.equal((response.data as any).reason, "migration_pending");
  });
});

describe("renter charges: migration 0031 runs on Cloudflare D1", () => {
  test("every LIKE/GLOB pattern is at most 50 bytes (D1 refuses longer ones as too complex)", () => {
    const sql = loadMigrationSql("0031_renter_charges.sql");
    const patterns = [...sql.matchAll(/\b(?:GLOB|LIKE)\s+'([^']*)'/gi)].map((m) => m[1]);
    assert.ok(patterns.length >= 2);
    for (const pattern of patterns) assert.ok(Buffer.byteLength(pattern) <= 50, pattern);
  });
});
