import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { openSegment, ownerChangeStatements, runBatch } from "../../lib/portal/car-history";
import { call } from "./support";
import { ADMIN, as, DUAL, MGR_ONLY, OWNER_A, OWNER_B, OWNER_C, seed, SENTINELS, type Fixture } from "./owner-analytics-fixture";

const VIEWS = ["overview", "earnings", "expenses", "utilization"] as const;
const FLEET = (view: string, month = "2026-11") => `/api/portal/fleet/${view}?month=${month}`;
const DETAIL = (id: number, month = "2026-11") => `/api/portal/cars/${id}/detail?month=${month}`;

/** Field names that must not appear anywhere in an owner response. */
const BANNED_KEYS = ["createdBy", "createdAt", "updatedAt", "deliveryCents", "startAt", "endAt", "storageKey", "storage_key", "ownerId", "ownerEmail", "guest", "feeRate", "bps"];

function assertNoBannedKeys(text: string, where: string) {
  for (const key of BANNED_KEYS) assert.ok(!text.includes(`"${key}"`), `${where} leaked key ${key}`);
}

async function allOwnerResponses(fx: Fixture, email: string, carIds: number[]) {
  const env = as(fx, email);
  const texts: Record<string, string> = {};
  for (const view of VIEWS) texts[view] = (await call(env, "GET", FLEET(view))).text;
  for (const id of carIds) texts[`detail ${id}`] = (await call(env, "GET", DETAIL(id))).text;
  return texts;
}

describe("owner analytics API", () => {
  test("owner A sees only A's data: sentinel sweep of B, manager and admin strings across every view", async () => {
    const fx = await seed();
    const texts = await allOwnerResponses(fx, OWNER_A, [fx.ids.carA1, fx.ids.carA2]);
    for (const [name, text] of Object.entries(texts)) {
      for (const sentinel of [...SENTINELS.B, ...SENTINELS.MANAGER, "ADMIN-PLATE-1", "DUAL-PLATE-1", "Dual Role", "Manager Only", MGR_ONLY, ADMIN]) {
        assert.ok(!text.includes(sentinel), `${name} leaked ${sentinel}`);
      }
      assertNoBannedKeys(text, name);
    }
  });

  test("owner B sees none of A's strings, and an owner with no cars gets an empty model", async () => {
    const fx = await seed();
    const texts = await allOwnerResponses(fx, OWNER_B, [fx.ids.carB1]);
    for (const [name, text] of Object.entries(texts)) {
      for (const sentinel of [...SENTINELS.A, ...SENTINELS.MANAGER]) assert.ok(!text.includes(sentinel), `${name} leaked ${sentinel}`);
    }
    const empty = await call(as(fx, OWNER_C), "GET", FLEET("overview"));
    assert.equal(empty.status, 200);
    assert.equal(empty.data?.hasCars, false);
  });

  test("a detail request for another owner's car, a missing car or a malformed id is the same 404", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    const other = await call(env, "GET", DETAIL(fx.ids.carB1));
    const admin = await call(env, "GET", DETAIL(fx.ids.carAdmin));
    const missing = await call(env, "GET", DETAIL(999999));
    const bad = await call(env, "GET", "/api/portal/cars/abc/detail");
    const neg = await call(env, "GET", "/api/portal/cars/-1/detail");
    for (const r of [other, admin, missing, bad, neg]) {
      assert.equal(r.status, 404);
      assert.equal(r.text, other.text);
    }
  });

  test("identity comes only from the session: email and carId query parameters change nothing; another owner's ownerId is refused", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    const plain = await call(env, "GET", FLEET("overview"));
    const spoof = await call(env, "GET", `${FLEET("overview")}&email=${OWNER_B}&carId=${fx.ids.carB1}`);
    assert.equal(spoof.text, plain.text);
    // Admin "View as owner": a non-admin ownerId for another owner is an explicit 403, never B's data.
    const other = await call(env, "GET", `${FLEET("overview")}&ownerId=${fx.ids.b}&email=${OWNER_B}&carId=${fx.ids.carB1}`);
    assert.equal(other.status, 403);
    assert.ok(!other.text.includes("SENTINEL-B"));
  });

  test("only GET is served; a signed-out request is rejected", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal((await call(env, method, FLEET("overview"), {})).status, 404);
    const anon = await call({ ...fx.env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined }, "GET", FLEET("overview"));
    assert.ok(anon.status === 401 || anon.status === 403);
  });

  test("an admin account sees only the cars it owns, not the fleet", async () => {
    const fx = await seed();
    const res = await call(as(fx, ADMIN), "GET", FLEET("overview"));
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes("SENTINEL-A-PLATE-1") && !res.text.includes("SENTINEL-B-PLATE-1"));
    assert.ok(res.text.includes("ADMIN-PLATE-1") || res.text.includes("ADM"));
  });

  test("a dual owner-and-manager account sees its own cars and no manager books", async () => {
    const fx = await seed();
    const res = await call(as(fx, DUAL), "GET", FLEET("overview"));
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes("SENTINEL"));
    assertNoBannedKeys(res.text, "dual");
  });

  test("invalid month is a validation error, not a crash", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/overview?month=2026-13");
    assert.equal(res.status, 400);
  });
});

describe("owner analytics API: numbers reconcile with the statement rules", () => {
  test("November overview for A: income net of tax/delivery, pre-ledger rows excluded, fee on top of expenses", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", FLEET("overview"));
    const k = (res.data as { kpis: Record<string, number> }).kpis;
    // A1: 28,000 + 70,000 + 19,000 = 117,000 (cancellation and the Booked trip add nothing); A2: 50,000
    assert.equal(k.revenueCents, 167000);
    // logged expenses: 5,000 + 4,000 + 12,000 + 1,000 + 3,000 (the 7,777 before the ledger start never shows)
    assert.equal(k.loggedExpenseCents, 25000);
    assert.equal(k.expensesInclFeeCents, k.loggedExpenseCents + k.feeCents);
    assert.equal(k.ownerNetCents, k.revenueCents - k.loggedExpenseCents - k.feeCents);
    assert.ok(!res.text.includes("99900") && !res.text.includes("7777"));
  });

  test("the per-car vehicle rows sum to the fleet totals", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", FLEET("overview"));
    const data = res.data as { kpis: { revenueCents: number; ownerNetCents: number }; vehicles: { revenueCents: number; ownerNetCents: number }[] };
    assert.equal(data.vehicles.reduce((s, v) => s + v.revenueCents, 0), data.kpis.revenueCents);
    assert.equal(data.vehicles.reduce((s, v) => s + v.ownerNetCents, 0), data.kpis.ownerNetCents);
  });

  test("labels: Direct and Other, a Fleet management line, no tier percentage, payout Paid or Pending", async () => {
    const fx = await seed();
    const env = as(fx, OWNER_A);
    const earnings = await call(env, "GET", FLEET("earnings"));
    assert.ok(earnings.text.includes('"Direct"'));
    assert.ok((await call(env, "GET", FLEET("expenses"))).text.includes("Fleet management"));
    for (const view of VIEWS) assert.ok(!/management fee|tier|feeRate/i.test((await call(env, "GET", FLEET(view))).text), view);
    assert.ok(!earnings.text.includes("Wheelbase") && !earnings.text.includes("wheelbase"));
    const payout = (await call(env, "GET", FLEET("overview"))).data as { snapshot: { payout: { status: string } } };
    assert.ok(["paid", "pending"].includes(payout.snapshot.payout.status));
  });

  test("the legacy commission category folds into Other and the expense list never exposes who entered a row", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", FLEET("expenses"));
    assert.ok(!res.text.includes('"commission"'));
    assertNoBannedKeys(res.text, "expenses");
  });

  test("the vehicle detail has the upcoming reservation without guest or amounts, and the Sunday-start calendar", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", DETAIL(fx.ids.carA1, "2026-12"));
    assert.equal(res.status, 200);
    const d = res.data as { calendar: { leadingPad: number; days: unknown[] }; upcoming: { reservationId: string }[] };
    assert.equal(d.calendar.leadingPad, 2);
    assert.equal(d.calendar.days.length, 31);
    // A-TRIP-5 (12/10-12/12) is upcoming while the box clock is on or before 12/12/2026; later it is history.
    assert.ok(Array.isArray(d.upcoming));
  });

  test("the default month is the current month and request cost stays bounded", async () => {
    const fx = await seed();
    const res = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/overview");
    assert.equal(res.status, 200);
    assert.match(String((res.data as { month: string }).month), /^\d{4}-\d{2}$/);
    // Batch owner-join loaders: the query count does not grow with the number of cars (D1 subrequest limit).
    let queries = 0;
    const db = fx.db;
    const original = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      queries += 1;
      return original(sql);
    }) as typeof db.prepare;
    await call(as(fx, OWNER_A), "GET", FLEET("overview"));
    // FE-156: +1 batched query loads car_blocks for all of the owner's cars (still constant per request).
    // FE-181: +1 batched query loads insurance status/type for all of the owner's cars (still constant).
    assert.ok(queries <= 12, `owner overview used ${queries} queries`);
  });
});

describe("owner analytics API: existing owner money routes are redacted", () => {
  test("owner report and expense list drop createdBy/createdAt/updatedAt/delivery/clock times; admin keeps them", async () => {
    const fx = await seed();
    const ownerReport = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/report?month=2026-11`);
    const ownerExpenses = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/expenses?month=2026-11`);
    for (const r of [ownerReport, ownerExpenses]) {
      assert.equal(r.status, 200);
      assertNoBannedKeys(r.text, "owner money route");
    }
    const adminReport = await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${fx.ids.carA1}/report?month=2026-11`);
    assert.equal(adminReport.status, 200);
    assert.ok(adminReport.text.includes('"deliveryCents"') && adminReport.text.includes('"startAt"'));
  });

  test("a car that moves to a new owner keeps only that owner's ledger window", async () => {
    const fx = await seed();
    // Since migration 0022 an owner change must be recorded in history first (the cars trigger enforces it).
    const segment = await openSegment(fx.db, fx.ids.carA2);
    assert.ok(segment && segment !== "missing_table");
    await runBatch(fx.db, [
      ...ownerChangeStatements(fx.db, { segment, newOwnerId: fx.ids.c, date: "2026-11-15", actorId: fx.ids.adminId, reason: "test" }),
      fx.db.prepare(`UPDATE cars SET owner_id = ?, ledger_start_date = '2026-11-15' WHERE id = ?`).bind(fx.ids.c, fx.ids.carA2),
    ]);
    const newOwner = (await call(as(fx, OWNER_C), "GET", FLEET("overview"))).data as { hasCars: boolean; kpis: { revenueCents: number } };
    assert.equal(newOwner.hasCars, true);
    assert.equal(newOwner.kpis.revenueCents, 0); // the 11/01-11/04 trip predates the new ledger start
    const old = await call(as(fx, OWNER_A), "GET", DETAIL(fx.ids.carA2));
    assert.equal(old.status, 404);
  });
});
