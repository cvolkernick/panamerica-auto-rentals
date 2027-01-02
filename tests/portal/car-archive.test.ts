import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { canOpenReceipt } from "../../lib/portal/receipts";
import { recordsToCsv, snapshotVerified, windowMonthList } from "../../lib/portal/car-archive";
import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import { call, putW9OnFile, request } from "./support";
import { addExpense, addFile, addTrip, ADMIN, as, MGR_ONLY, OWNER_A, OWNER_B, OWNER_C, seed } from "./owner-analytics-fixture";

// Car history slice B: closed-period statements reproducible from the closing snapshots (sha256 verified,
// drift 0), per-party archives inside the caller's window, admin full export, receipt manifest.

type Fx = Awaited<ReturnType<typeof seed>>;
const DATE = "2026-12-01";

/** GET with the raw response (headers, CSV bodies). */
async function raw(env: PortalEnv, path: string) {
  const response = await handlePortal(request("GET", path, { origin: null }), env);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, data: response.headers.get("content-type")?.includes("json") ? (JSON.parse(text) as unknown) : null };
}

const BANNED_KEYS = [
  "createdBy",
  "createdAt",
  "updatedAt",
  "deliveryCents",
  "startAt",
  "endAt",
  "platformFeesCents",
  "pendingPayoutCents",
  "pendingTripCount",
  "hasPending",
  "feeTiers",
  "feeRate",
  "bps",
  "paymentMethod",
  "method",
  "storedIn",
  "drive_file_id",
  "r2_key",
];

function assertOwnerSafe(text: string, where: string) {
  for (const key of BANNED_KEYS) assert.ok(!text.includes(`"${key}"`) && !text.includes(`,${key},`), `${where} leaked ${key}`);
  assert.ok(!text.toLowerCase().includes("wheelbase"), `${where} leaked the raw Wheelbase label`);
}

/** Settle owner A's November balance, then move car A1 to owner C on 12/01 (one closing snapshot). */
async function transferA1(fx: Fx): Promise<void> {
  const admin = as(fx, ADMIN);
  const plan = await call(admin, "GET", `/api/portal/admin/cars/${fx.ids.carA1}/reconcile?action=transfer-owner&date=${DATE}&ownerId=${fx.ids.c}`);
  const balance = (plan.data as { blockers: { code: string; balanceCents?: number }[] }).blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0;
  if (balance > 0) {
    await putW9OnFile(admin, fx.ids.a);
    const paid = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/payouts`, { periodMonth: "2026-11", paidDate: "2026-11-30", amountCents: balance, note: "settle" });
    assert.equal(paid.status, 201, paid.text);
  }
  const done = await call(admin, "POST", `/api/portal/admin/cars/${fx.ids.carA1}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
  assert.equal(done.status, 200, done.text);
}

describe("closing snapshots: reproducible and verified", () => {
  test("history lists segments and a sha256-verified snapshot; the frozen statement has zero drift, before and after later activity", async () => {
    const fx = await seed();
    await transferA1(fx);
    const admin = as(fx, ADMIN);
    const history = await call(admin, "GET", `/api/portal/admin/cars/${fx.ids.carA1}/history`);
    assert.equal(history.status, 200, history.text);
    const h = history.data as { segments: { ownerId: number; endDate: string | null }[]; snapshots: { id: number; role: string; sha256Verified: boolean; windowEnd: string }[] };
    assert.deepEqual(h.segments.map((s) => [s.ownerId, s.endDate]), [[fx.ids.a, DATE], [fx.ids.c, null]]);
    assert.equal(h.snapshots.length, 1);
    assert.equal(h.snapshots[0].role, "owner");
    assert.equal(h.snapshots[0].sha256Verified, true);

    const path = `/api/portal/admin/cars/${fx.ids.carA1}/snapshots/${h.snapshots[0].id}`;
    const before = await call(admin, "GET", path);
    assert.equal(before.status, 200, before.text);
    const b = before.data as { snapshot: { sha256Verified: boolean }; statement: { months: { month: string }[] }; drift: { zero: boolean } };
    assert.equal(b.snapshot.sha256Verified, true);
    assert.equal(b.drift.zero, true, JSON.stringify(b.drift));
    assert.deepEqual(b.statement.months.map((m) => m.month), ["2026-11"]);

    // Later activity on the car under the new owner, and a later expense: the closed period does not move.
    await addTrip(fx.db, fx.ids.carA1, { id: "C-TRIP-1", start: "2026-12-02", end: "2026-12-04", payout: 40000 });
    await addExpense(fx.db, fx.ids.carA1, fx.ids.c, "2026-12-03", "fuel", 2500, "C fuel");
    const after = await call(admin, "GET", path);
    assert.deepEqual(after.data, before.data, "the frozen statement and its drift are identical after later activity");
  });

  test("history reports the car's lifecycle status: retired after a retirement", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const before = await call(admin, "GET", `/api/portal/admin/cars/${fx.ids.carDual}/history`);
    assert.equal(before.status, 200, before.text);
    assert.equal((before.data as { car: { status: string } }).car.status, "active");
    const plan = await call(admin, "GET", `/api/portal/admin/cars/${fx.ids.carDual}/reconcile?action=retire&date=${DATE}`);
    const owed = (plan.data as { blockers: { code: string; balanceCents?: number }[] }).blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0;
    if (owed > 0) {
      await putW9OnFile(admin, fx.ids.dual);
      const paid = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.dual}/payouts`, { periodMonth: "2026-11", paidDate: "2026-11-30", amountCents: owed, note: "settle" });
      assert.equal(paid.status, 201, paid.text);
    }
    const retired = await call(admin, "POST", `/api/portal/admin/cars/${fx.ids.carDual}/retire`, { date: DATE });
    assert.equal(retired.status, 200, retired.text);
    const after = await call(admin, "GET", `/api/portal/admin/cars/${fx.ids.carDual}/history`);
    assert.deepEqual((after.data as { car: { status: string; retiredAt: string | null } }).car, {
      ...(after.data as { car: object }).car,
      status: "retired",
      retiredAt: "2026-12-01",
    });
  });

  test("a changed statement no longer verifies (sha256 check), and the database refuses to change one", async () => {
    const fx = await seed();
    await transferA1(fx);
    const row = await fx.db.prepare(`SELECT id, statement_json, content_sha256 FROM car_closing_snapshots`).first<{ id: number; statement_json: string; content_sha256: string }>();
    assert.ok(row);
    assert.equal(await snapshotVerified(row), true);
    assert.equal(await snapshotVerified({ ...row, statement_json: row.statement_json.replace("2026-11", "2026-10") }), false);
    await assert.rejects(fx.db.prepare(`UPDATE car_closing_snapshots SET statement_json = '{}' WHERE id = ?`).bind(row.id).run());
  });

  test("admin-only, unknown snapshot 404, and 409 migration_pending before 0022", async () => {
    const fx = await seed();
    assert.equal((await call(as(fx, OWNER_A), "GET", `/api/portal/admin/cars/${fx.ids.carA1}/history`)).status, 403);
    assert.equal((await call(as(fx, MGR_ONLY), "GET", `/api/portal/admin/cars/${fx.ids.carA1}/archive`)).status, 403);
    assert.equal((await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${fx.ids.carA1}/snapshots/99`)).status, 404);
    assert.equal((await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA1}/archive`, {})).status, 405);
    const old = await seed({ skip: ["0022_car_history.sql", "0023_car_history_backfill.sql", "0049_owner_level_payouts.sql"] });
    const res = await call(as(old, ADMIN), "GET", `/api/portal/admin/cars/${old.ids.carA1}/history`);
    assert.equal(res.status, 409);
    assert.equal((res.data as { reason: string }).reason, "migration_pending");
  });
});

describe("owner archive (caller's window, owner allowlists)", () => {
  test("the past owner gets their window only, read-only, with the frozen month matching and receipts linked", async () => {
    const fx = await seed();
    await transferA1(fx);
    await addTrip(fx.db, fx.ids.carA1, { id: "C-TRIP-1", start: "2026-12-02", end: "2026-12-04", payout: 40000 });
    const res = await raw(as(fx, OWNER_A), `/api/portal/cars/${fx.ids.carA1}/archive`);
    assert.equal(res.status, 200, res.text);
    const data = res.data as {
      window: { start: string; end: string | null; readOnly: boolean };
      months: { month: string; frozen: { matchesLive: boolean; snapshotId: number } | null }[];
      snapshots: { sha256Verified: boolean }[];
      receipts: { id: number; url: string }[];
    };
    assert.deepEqual(data.window, { start: "2026-11-01", end: DATE, readOnly: true });
    assert.deepEqual(data.months.map((m) => m.month), ["2026-11"]);
    assert.equal(data.months[0].frozen?.matchesLive, true);
    assert.equal(data.snapshots.length, 1);
    assert.equal(data.snapshots[0].sha256Verified, true);
    assert.equal(data.receipts.length, 1);
    assert.equal(data.receipts[0].url, `/api/portal/files/${data.receipts[0].id}`);
    assert.ok(res.text.includes("SENTINEL-A-TRIP-1"));
    assert.ok(!res.text.includes("C-TRIP-1"), "nothing after the window");
    assert.ok(!res.text.includes("A-TRIP-PRE"), "nothing before the ledger start");
    assertOwnerSafe(res.text, "owner archive json");
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="car-${fx.ids.carA1}-owner-archive.json"`);
    // Every receipt link resolves for this owner (from R2 or Drive alike) and not for the new owner.
    assert.equal(await canOpenReceipt(fx.db, data.receipts[0].id, fx.ids.a, false), true);
    assert.equal(await canOpenReceipt(fx.db, data.receipts[0].id, fx.ids.c, false), false);
  });

  test("the new owner sees nothing before their window and none of the previous owner's snapshots", async () => {
    const fx = await seed();
    await transferA1(fx);
    await addTrip(fx.db, fx.ids.carA1, { id: "C-TRIP-1", start: "2026-12-02", end: "2026-12-04", payout: 40000 });
    const res = await call(as(fx, OWNER_C), "GET", `/api/portal/cars/${fx.ids.carA1}/archive`);
    assert.equal(res.status, 200, res.text);
    const data = res.data as { window: { start: string }; months: { month: string }[]; snapshots: unknown[] };
    assert.equal(data.window.start, DATE);
    assert.ok(data.months.every((m) => m.month >= "2026-12"));
    assert.deepEqual(data.snapshots, []);
    assert.ok(res.text.includes("C-TRIP-1"));
    for (const id of ["SENTINEL-A-TRIP-1", "A-TRIP-2", "SENTINEL-A-NOTE-OIL", "SENTINEL-A-RECEIPT.pdf"]) assert.ok(!res.text.includes(id), `leaked ${id}`);
    assertOwnerSafe(res.text, "new owner archive");
  });

  test("another owner's car is 404; a bad format is 400; CSV is owner-safe and formula-safe", async () => {
    const fx = await seed();
    await addExpense(fx.db, fx.ids.carA2, fx.ids.a, "2026-11-20", "maintenance", 100, "=HYPERLINK(\"x\")");
    assert.equal((await call(as(fx, OWNER_B), "GET", `/api/portal/cars/${fx.ids.carA1}/archive`)).status, 404);
    assert.equal((await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA2}/archive?format=xml`)).status, 400);
    const res = await raw(as(fx, OWNER_A), `/api/portal/cars/${fx.ids.carA2}/archive?format=csv`);
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers.get("content-type") ?? "", /^text\/csv/);
    assert.ok(res.text.startsWith("record,"));
    assert.ok(res.text.includes("\r\nmonth,2026-11,"));
    assert.ok(res.text.includes("\r\ntrip,2026-11,"));
    assert.ok(res.text.includes(`"'=HYPERLINK(""x"")"`), "a formula-looking cell is neutralized");
    assertOwnerSafe(res.text, "owner archive csv");
  });
});

describe("manager archive (own windows only)", () => {
  test("the manager gets their car's statements and ledger, no owner payouts; a car they never had is 404", async () => {
    const fx = await seed();
    const env = as(fx, MGR_ONLY);
    const res = await call(env, "GET", `/api/portal/manager/cars/${fx.ids.carA1}/archive`);
    assert.equal(res.status, 200, res.text);
    const data = res.data as { months: { month: string; trips: unknown[] }[]; snapshots: unknown[] };
    assert.ok(data.months.some((m) => m.month === "2026-11" && m.trips.length > 0));
    assert.ok(!res.text.includes("SENTINEL-A-PAYNOTE"), "owner payouts stay out");
    assert.equal((await call(env, "GET", `/api/portal/manager/cars/${fx.ids.carA2}/archive`)).status, 404);
    const csv = await raw(env, `/api/portal/manager/cars/${fx.ids.carA1}/archive?format=csv`);
    assert.equal(csv.status, 200);
    assert.ok(csv.text.startsWith("record,"));
  });
});

describe("admin full archive", () => {
  test("every row of the car, segments, snapshots with frozen statements, and receipts with their current location", async () => {
    const fx = await seed();
    const driveFile = await addFile(fx.db, fx.ids.adminId, "archived-receipt.pdf");
    await fx.db.prepare(`UPDATE expense_files SET storage_backend = 'drive', drive_file_id = 'drive-file-xyz-0001' WHERE id = ?`).bind(driveFile).run();
    await addExpense(fx.db, fx.ids.carA1, fx.ids.adminId, "2026-11-21", "maintenance", 1500, "archived receipt", driveFile);
    await transferA1(fx);
    const admin = as(fx, ADMIN);
    const res = await call(admin, "GET", `/api/portal/admin/cars/${fx.ids.carA1}/archive`);
    assert.equal(res.status, 200, res.text);
    const data = res.data as {
      segments: unknown[];
      snapshots: { sha256Verified: boolean; statement: { months: unknown[] } }[];
      trips: { external_trip_id: string }[];
      receipts: { id: number; storedIn: string; url: string }[];
    };
    assert.equal(data.segments.length, 2);
    assert.equal(data.snapshots[0].sha256Verified, true);
    assert.ok(data.snapshots[0].statement.months.length > 0);
    assert.ok(data.trips.some((t) => t.external_trip_id === "A-TRIP-PRE"), "admin export keeps pre-ledger rows");
    const drive = data.receipts.find((r) => r.id === driveFile);
    assert.deepEqual(drive && { storedIn: drive.storedIn, url: drive.url }, { storedIn: "drive", url: `/api/portal/files/${driveFile}` });
    assert.ok(data.receipts.some((r) => r.storedIn === "r2"));
    // The past owner's archive lists the Drive receipt with the same link, without its location.
    const owner = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${fx.ids.carA1}/archive`);
    assert.ok((owner.data as { receipts: { id: number }[] }).receipts.some((r) => r.id === driveFile));
    assertOwnerSafe(owner.text, "owner archive with a Drive receipt");
    const csv = await raw(admin, `/api/portal/admin/cars/${fx.ids.carA1}/archive?format=csv`);
    assert.equal(csv.status, 200);
    for (const kind of ["segment", "snapshot", "trip", "expense", "payout", "receipt"]) assert.ok(csv.text.includes(`\r\n${kind},`), `csv has ${kind} rows`);
  });
});

describe("helpers", () => {
  test("windowMonthList stops at the month before an exclusive end, or at the current month", () => {
    assert.deepEqual(windowMonthList("2026-11-01", "2026-12-01", "2027-02"), ["2026-11"]);
    assert.deepEqual(windowMonthList("2026-11-15", null, "2027-01"), ["2026-11", "2026-12", "2027-01"]);
    assert.deepEqual(windowMonthList("2026-12-01", null, "2026-11"), []);
  });

  test("recordsToCsv unions keys, quotes, and neutralizes formulas", () => {
    const csv = recordsToCsv([
      { record: "a", x: 1, note: 'he said "hi", ok' },
      { record: "b", y: "+SUM(A1)", x: null },
    ]);
    assert.equal(csv, 'record,x,note,y\r\na,1,"he said ""hi"", ok",\r\nb,,,\'+SUM(A1)\r\n');
  });
});
