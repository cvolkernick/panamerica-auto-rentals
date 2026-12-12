/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
// Admin business financials (migration 0033). Synthetic data only: neutral, made-up entry names.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  businessSummary,
  feeMonthsInPeriod,
  MANAGEMENT_FEES_LABEL,
  parseBusinessEntryCreate,
  parseBusinessEntryPatch,
  parseBusinessPeriod,
  routeAdminBusinessFinancials,
} from "../../lib/portal/business-financials";
import { listAllCars } from "../../lib/portal/db";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { currentMonthEastern } from "../../lib/portal/ledger";
import { moneyToneClass } from "../../lib/portal/money-tone";
import { carStatementTotals } from "../../lib/portal/statement-store";
import { createMemoryD1 } from "./memory-d1";
import { call, devEnv, PANAMERICA } from "./support";
import { ADMIN, as, DUAL, MGR_ONLY, OWNER_A, OWNER_B, seed } from "./owner-analytics-fixture";

const PATH = "/api/portal/admin/business-financials";
const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";

const VACUUM = { name: "Shop Vacuum", category: "Equipment & Cleaning", amountCents: 12999, entryDate: "2026-11-14", note: "For interior cleaning" };
const TOWELS = { name: "Microfiber Towels", category: "Supplies", amountCents: 2450, entryDate: "2026-12-02" };
const SETUP_FEE = { name: "Partner Setup Fee", category: "Onboarding", amountCents: 25000, entryDate: "2026-11-20" };

function anonEnv(env: PortalEnv): PortalEnv {
  return {
    ...env,
    PORTAL_DEV_AUTH: undefined,
    PORTAL_DEV_EMAIL: undefined,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  } as PortalEnv;
}

async function bearer(env: PortalEnv, token: string, method: string, path: string, body?: unknown) {
  const headers = new Headers({ authorization: "Bearer " + token, "x-agent-name": "Test agent" });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await handlePortal(
    new Request("http://127.0.0.1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

describe("admin business financials: access", () => {
  test("signed-out callers get 401 on every route", async () => {
    const fx = await seed();
    const env = anonEnv(fx.env);
    for (const [method, path, body] of [
      ["GET", PATH, undefined],
      ["POST", PATH + "/expenses", VACUUM],
      ["PATCH", PATH + "/expenses/1", { amountCents: 1 }],
      ["DELETE", PATH + "/expenses/1", undefined],
      ["POST", PATH + "/revenues", SETUP_FEE],
      ["PATCH", PATH + "/revenues/1", { amountCents: 1 }],
      ["DELETE", PATH + "/revenues/1", undefined],
    ] as const) {
      const response = await call(env, method, path, body);
      assert.equal(response.status, 401, method + " " + path);
    }
  });

  test("owners, managers and dual-role accounts get 403 not_admin and nothing is written", async () => {
    const fx = await seed();
    await call(as(fx, ADMIN), "POST", PATH + "/expenses", VACUUM);
    for (const email of [OWNER_A, OWNER_B, MGR_ONLY, DUAL]) {
      const env = as(fx, email);
      const read = await call(env, "GET", PATH);
      assert.equal(read.status, 403, email);
      assert.equal((read.data as any).error, "forbidden");
      assert.doesNotMatch(read.text, /Shop Vacuum/);
      assert.equal((await call(env, "POST", PATH + "/expenses", TOWELS)).status, 403, email);
      assert.equal((await call(env, "POST", PATH + "/revenues", SETUP_FEE)).status, 403, email);
      assert.equal((await call(env, "PATCH", PATH + "/expenses/1", { amountCents: 1 })).status, 403, email);
      assert.equal((await call(env, "DELETE", PATH + "/expenses/1")).status, 403, email);
    }
    const count = await fx.db.prepare("SELECT COUNT(*) AS n FROM business_expenses").bind().first<{ n: number }>();
    assert.equal(Number(count?.n), 1);
    const revenues = await fx.db.prepare("SELECT COUNT(*) AS n FROM business_revenues").bind().first<{ n: number }>();
    assert.equal(Number(revenues?.n), 0);
  });

  test("team, read, payout and ops payout tokens cannot reach the admin routes or a team alias", async () => {
    const fx = await seed();
    const env = anonEnv(fx.env);
    for (const token of [FULL, READ, PAYOUT, OPS]) {
      const read = await bearer(env, token, "GET", PATH);
      assert.ok(read.status === 401 || read.status === 403, "admin GET " + read.status);
      const write = await bearer(env, token, "POST", PATH + "/expenses", VACUUM);
      assert.ok(write.status === 401 || write.status === 403, "admin POST " + write.status);
      const alias = await bearer(env, token, "GET", "/api/portal/team/business-financials");
      assert.ok([403, 404].includes(alias.status), "team alias " + alias.status);
      assert.doesNotMatch(alias.text, /grossRevenueCents/);
    }
    const count = await fx.db.prepare("SELECT COUNT(*) AS n FROM business_expenses").bind().first<{ n: number }>();
    assert.equal(Number(count?.n), 0);
  });
});

describe("admin business financials: CRUD", () => {
  test("expenses: create, list, edit, delete", async () => {
    const env = devEnv(PANAMERICA);
    const created = await call(env, "POST", PATH + "/expenses", VACUUM);
    assert.equal(created.status, 201);
    const entry = (created.data as any).entry;
    assert.deepEqual(
      { name: entry.name, category: entry.category, amountCents: entry.amountCents, entryDate: entry.entryDate, note: entry.note },
      VACUUM
    );
    assert.equal(Object.keys(entry).sort().join(","), "amountCents,category,createdAt,entryDate,id,name,note,updatedAt");

    const patched = await call(env, "PATCH", PATH + "/expenses/" + entry.id, { amountCents: 11999, note: null });
    assert.equal(patched.status, 200);
    assert.equal((patched.data as any).entry.amountCents, 11999);
    assert.equal((patched.data as any).entry.note, null);
    assert.equal((patched.data as any).entry.name, "Shop Vacuum");

    const list = await call(env, "GET", PATH);
    assert.equal(list.status, 200);
    assert.equal((list.data as any).expenses.length, 1);
    assert.equal((list.data as any).summary.expenseCents, 11999);

    assert.equal((await call(env, "DELETE", PATH + "/expenses/" + entry.id)).status, 200);
    assert.equal((await call(env, "DELETE", PATH + "/expenses/" + entry.id)).status, 404);
    assert.equal((await call(env, "PATCH", PATH + "/expenses/" + entry.id, { amountCents: 5 })).status, 404);
    const after = await call(env, "GET", PATH);
    assert.equal((after.data as any).expenses.length, 0);
  });

  test("revenues: create, edit, delete, and the two tables stay separate", async () => {
    const env = devEnv(PANAMERICA);
    const created = await call(env, "POST", PATH + "/revenues", SETUP_FEE);
    assert.equal(created.status, 201);
    const id = (created.data as any).entry.id;
    const patched = await call(env, "PATCH", PATH + "/revenues/" + id, { name: "Partner Onboarding Fee", category: "Onboarding" });
    assert.equal((patched.data as any).entry.name, "Partner Onboarding Fee");
    assert.equal((await call(env, "PATCH", PATH + "/expenses/" + id, { amountCents: 5 })).status, 404);
    const list = await call(env, "GET", PATH);
    assert.equal((list.data as any).revenues.length, 1);
    assert.equal((list.data as any).expenses.length, 0);
    assert.equal((await call(env, "DELETE", PATH + "/revenues/" + id)).status, 200);
    assert.equal(((await call(env, "GET", PATH)).data as any).revenues.length, 0);
  });

  test("bad ids and methods", async () => {
    const env = devEnv(PANAMERICA);
    assert.equal((await call(env, "PATCH", PATH + "/expenses/abc", { amountCents: 1 })).status, 404);
    assert.equal((await call(env, "DELETE", PATH + "/revenues/0")).status, 404);
    assert.equal((await call(env, "GET", PATH + "/other")).status, 404);
    assert.equal((await call(env, "POST", PATH, VACUUM)).status, 405);
    assert.equal((await call(env, "GET", PATH + "/expenses")).status, 405);
    assert.equal((await call(env, "PUT", PATH + "/expenses/1", VACUUM)).status, 405);
  });
});

describe("admin business financials: validation", () => {
  test("create refuses missing and bad fields", async () => {
    const env = devEnv(PANAMERICA);
    const bad = await call(env, "POST", PATH + "/expenses", { name: " ", category: "", amountCents: 0, entryDate: "2026-02-30", extra: 1 });
    assert.equal(bad.status, 400);
    const fields = (bad.data as any).fields;
    for (const key of ["name", "category", "amountCents", "entryDate", "extra"]) assert.ok(fields[key], key);
    for (const amountCents of [-5, 12.5, "100", 100_000_001]) {
      const response = await call(env, "POST", PATH + "/revenues", { ...SETUP_FEE, amountCents });
      assert.equal(response.status, 400, String(amountCents));
    }
    assert.equal((await call(env, "POST", PATH + "/expenses", { ...VACUUM, name: "x".repeat(121) })).status, 400);
    assert.equal((await call(env, "POST", PATH + "/expenses", { ...VACUUM, note: "x".repeat(501) })).status, 400);
    assert.equal((await call(env, "POST", PATH + "/expenses", { ...VACUUM, entryDate: "11/14/2026" })).status, 400);
  });

  test("patch needs at least one known field", async () => {
    const env = devEnv(PANAMERICA);
    const id = ((await call(env, "POST", PATH + "/expenses", VACUUM)).data as any).entry.id;
    assert.equal((await call(env, "PATCH", PATH + "/expenses/" + id, {})).status, 400);
    assert.equal((await call(env, "PATCH", PATH + "/expenses/" + id, { owner: 1 })).status, 400);
    assert.equal((await call(env, "PATCH", PATH + "/expenses/" + id, { amountCents: 0 })).status, 400);
  });

  test("pure parsers", () => {
    assert.equal(parseBusinessEntryCreate(null).ok, false);
    const ok = parseBusinessEntryCreate({ ...TOWELS, name: "  Microfiber   Towels " });
    assert.ok(ok.ok);
    if (ok.ok) {
      assert.equal(ok.value.name, "Microfiber Towels");
      assert.equal(ok.value.note, null);
    }
    const patch = parseBusinessEntryPatch({ note: "  " });
    assert.ok(patch.ok);
    if (patch.ok) assert.equal(patch.value.note, null);
    const today = "2026-12-12";
    assert.deepEqual(parseBusinessPeriod(new URLSearchParams(""), today), {
      ok: true,
      value: { kind: "all", label: "All time", month: null, start: null, end: null },
    });
    const ytd = parseBusinessPeriod(new URLSearchParams("period=ytd"), today);
    assert.ok(ytd.ok && ytd.value.kind === "ytd" && ytd.value.start === "2026-01-01" && ytd.value.end === "2027-01-01");
    const dec = parseBusinessPeriod(new URLSearchParams("month=2026-12&period=ytd"), today);
    assert.ok(dec.ok && dec.value.kind === "month" && dec.value.start === "2026-12-01" && dec.value.end === "2027-01-01");
    assert.equal(parseBusinessPeriod(new URLSearchParams("month=2026-13"), today).ok, false);
    assert.equal(parseBusinessPeriod(new URLSearchParams("period=week"), today).ok, false);
  });

  test("GET with a bad period is a 400", async () => {
    const env = devEnv(PANAMERICA);
    assert.equal((await call(env, "GET", PATH + "?month=2026-1")).status, 400);
    assert.equal((await call(env, "GET", PATH + "?period=forever")).status, 400);
  });
});

describe("admin business financials: rollup and net profit", () => {
  test("management fees roll up from every car's statements into gross revenue", async () => {
    const fx = await seed();
    const env = as(fx, ADMIN);
    const currentMonth = currentMonthEastern();
    let expectedFee = 0;
    for (const car of await listAllCars(fx.db)) {
      const totals = await carStatementTotals(fx.db, car, "2026-11", currentMonth);
      expectedFee += totals.months.filter((row) => row.month === "2026-11").reduce((sum, row) => sum + row.managementFeeCents, 0);
    }
    assert.ok(expectedFee > 0, "fixture trips earn a management fee");

    await call(env, "POST", PATH + "/expenses", VACUUM);
    await call(env, "POST", PATH + "/revenues", SETUP_FEE);
    const response = await call(env, "GET", PATH + "?month=2026-11");
    assert.equal(response.status, 200);
    const data = response.data as any;
    assert.equal(data.period.kind, "month");
    assert.equal(data.period.label, "November 2026");
    assert.equal(data.managementFees.label, MANAGEMENT_FEES_LABEL);
    assert.deepEqual(data.managementFees.months, [{ month: "2026-11", feeCents: expectedFee }]);
    assert.deepEqual(data.summary, {
      managementFeeCents: expectedFee,
      manualRevenueCents: 25000,
      grossRevenueCents: expectedFee + 25000,
      expenseCents: 12999,
      netProfitCents: expectedFee + 25000 - 12999,
    });
    // The business view carries no owner, car, trip or manager data.
    for (const leak of ["SENTINEL", "owner.a@", "PLATE", "VIN", "Sentinel Owner"]) assert.doesNotMatch(response.text, new RegExp(leak));
  });

  test("car expenses, owner payouts and owner costs are not business expenses", async () => {
    const fx = await seed();
    const data = (await call(as(fx, ADMIN), "GET", PATH)).data as any;
    assert.equal(data.summary.expenseCents, 0);
    assert.equal(data.summary.manualRevenueCents, 0);
    assert.equal(data.summary.netProfitCents, data.summary.managementFeeCents);
  });

  test("net profit positive, negative and zero (green, red, neutral)", async () => {
    const env = devEnv(PANAMERICA);
    const zero = ((await call(env, "GET", PATH)).data as any).summary;
    assert.equal(zero.netProfitCents, 0);
    assert.equal(moneyToneClass(zero.netProfitCents), "text-white");

    await call(env, "POST", PATH + "/expenses", VACUUM);
    const negative = ((await call(env, "GET", PATH)).data as any).summary;
    assert.equal(negative.netProfitCents, -12999);
    assert.equal(moneyToneClass(negative.netProfitCents), "text-red");

    await call(env, "POST", PATH + "/revenues", { ...SETUP_FEE, amountCents: 12999 });
    const even = ((await call(env, "GET", PATH)).data as any).summary;
    assert.equal(even.netProfitCents, 0);

    await call(env, "POST", PATH + "/revenues", { ...SETUP_FEE, name: "Second Setup Fee", amountCents: 500 });
    const positive = ((await call(env, "GET", PATH)).data as any).summary;
    assert.equal(positive.grossRevenueCents, 13499);
    assert.equal(positive.netProfitCents, 500);
    assert.equal(moneyToneClass(positive.netProfitCents), "text-green");

    assert.deepEqual(businessSummary(1000, 250, 1500), {
      managementFeeCents: 1000,
      manualRevenueCents: 250,
      grossRevenueCents: 1250,
      expenseCents: 1500,
      netProfitCents: -250,
    });
  });

  test("period filtering: month, year to date and all time", async () => {
    const db = createMemoryD1();
    const env: PortalEnv = { DB: db, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA };
    await call(env, "POST", PATH + "/expenses", { ...VACUUM, entryDate: "2025-12-31" });
    await call(env, "POST", PATH + "/expenses", { ...TOWELS, entryDate: "2026-11-01" });
    await call(env, "POST", PATH + "/expenses", { ...TOWELS, name: "Bookkeeping Software", category: "Software", amountCents: 1500, entryDate: "2026-11-30" });
    await call(env, "POST", PATH + "/revenues", { ...SETUP_FEE, entryDate: "2026-12-01" });

    const get = async (query: string) => {
      const response = await routeAdminBusinessFinancials(
        new Request("http://127.0.0.1" + PATH + query),
        db,
        PATH,
        "GET",
        1,
        { today: "2026-12-12" }
      );
      assert.ok(response);
      return (await response.json()) as any;
    };
    const nov = await get("?month=2026-11");
    assert.equal(nov.summary.expenseCents, 2450 + 1500);
    assert.equal(nov.summary.manualRevenueCents, 0);
    assert.deepEqual(nov.expenses.map((row: any) => row.entryDate), ["2026-11-30", "2026-11-01"]);
    const ytd = await get("?period=ytd");
    assert.equal(ytd.period.label, "2026 year to date");
    assert.equal(ytd.summary.expenseCents, 3950);
    assert.equal(ytd.summary.manualRevenueCents, 25000);
    assert.equal(ytd.summary.netProfitCents, 25000 - 3950);
    const all = await get("?period=all");
    assert.equal(all.summary.expenseCents, 3950 + 12999);
    assert.equal(all.expenses.length, 3);
    const dec2025 = await get("?month=2025-12");
    assert.equal(dec2025.summary.expenseCents, 12999);
    assert.equal(dec2025.summary.netProfitCents, -12999);
  });

  test("feeMonthsInPeriod keeps only the period's statement months", () => {
    const months = [
      { month: "2025-12", feeCents: 100 },
      { month: "2026-01", feeCents: 200 },
      { month: "2026-11", feeCents: 300 },
    ];
    assert.equal(feeMonthsInPeriod(months, { kind: "all", label: "All time", month: null, start: null, end: null }).length, 3);
    assert.deepEqual(
      feeMonthsInPeriod(months, { kind: "ytd", label: "2026 year to date", month: null, start: "2026-01-01", end: "2027-01-01" }).map((m) => m.month),
      ["2026-01", "2026-11"]
    );
    assert.deepEqual(
      feeMonthsInPeriod(months, { kind: "month", label: "November 2026", month: "2026-11", start: "2026-11-01", end: "2026-12-01" }),
      [{ month: "2026-11", feeCents: 300 }]
    );
  });
});

describe("admin business financials: before migration 0033", () => {
  test("every route answers 409 migration_pending", async () => {
    const env: PortalEnv = {
      DB: createMemoryD1({ skip: ["0033_admin_business_financials.sql"] }),
      PORTAL_DEV_AUTH: "1",
      PORTAL_DEV_EMAIL: PANAMERICA,
    };
    for (const [method, path, body] of [
      ["GET", PATH, undefined],
      ["POST", PATH + "/expenses", VACUUM],
      ["PATCH", PATH + "/revenues/1", { amountCents: 5 }],
      ["DELETE", PATH + "/expenses/1", undefined],
    ] as const) {
      const response = await call(env, method, path, body);
      assert.equal(response.status, 409, method + " " + path);
      assert.equal((response.data as any).reason, "migration_pending");
    }
  });
});
