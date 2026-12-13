/** eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
// GET /api/portal/team/business-financials (read-only rollups). Synthetic data only: neutral, made-up names.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { TURO_HEADERS } from "../../lib/portal/import/turo";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit, TEAM_SCOPES } from "../../lib/portal/team";
import { call, csvFile, devEnv, PANAMERICA, uploadImport } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";
const PATH = "/api/portal/team/business-financials";
const ADMIN_PATH = "/api/portal/admin/business-financials";
const AGENT = "Fleet test";
const MARKER = "Zebra Wash Supplies";
const NOTE_MARKER = "private-note-marker";

function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

function turoCsv(rows: Record<string, string>[]): string {
  return [TURO_HEADERS.join(","), ...rows.map((row) => TURO_HEADERS.map((h) => csvEscape(row[h] ?? "")).join(","))].join("\n");
}

// Total earnings $500.00 includes $108.00 Delivery, $43.00 tolls + gas reimbursements and $30.00 Extras.
const TURO_ROW: Record<string, string> = {
  "Reservation ID": "X100",
  Vehicle: "2022 Test Model 3 (TEST001)",
  "Vehicle name": "2022 Test Model 3",
  "Vehicle id": "10001",
  VIN: "1TSTCAR0000000001",
  "Trip start": "2026-11-01 11:00 AM",
  "Trip end": "2026-11-04 03:30 PM",
  "Trip status": "Completed",
  "Trip price": "$300.00",
  Delivery: "$108.00",
  Extras: "$30.00",
  "Tolls & tickets": "$18.00",
  "Gas reimbursement": "$25.00",
  "Total earnings": "$500.00",
};

function teamEnv(extra: Partial<PortalEnv> = {}): PortalEnv {
  return devEnv(PANAMERICA, {
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
    ...extra,
  });
}

async function team(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  opts: { agent?: string | null; cookie?: string } = {}
) {
  const headers = new Headers();
  if (opts.agent !== null) headers.set("x-agent-name", opts.agent ?? AGENT);
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (opts.cookie) headers.set("cookie", opts.cookie);
  const response = await handlePortal(new Request("http://127.0.0.1" + path, { method, headers }), env);
  const text = await response.text();
  return {
    status: response.status,
    data: text ? (JSON.parse(text) as Record<string, any>) : null,
    text,
    headers: response.headers,
  };
}

async function seeded() {
  const env = teamEnv();
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1, year: 2022, make: "Testmake", model: "Testmodel", color: "White", licensePlate: "TEST001", vin: "1TSTCAR0000000001",
  });
  assert.equal(created.status, 201, created.text);
  const form = new FormData();
  form.set("platform", "turo");
  form.set("file", csvFile("trip_earnings_export.csv", turoCsv([TURO_ROW])));
  const up = await uploadImport(env, form);
  assert.equal(up.status, 201);
  const id = (up.data as any).import.id;
  assert.equal((await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit")).status, 200);
  const expense = await call(env, "POST", ADMIN_PATH + "/expenses", {
    name: MARKER, category: "Supplies", amountCents: 12345, entryDate: "2026-11-14", note: NOTE_MARKER,
  });
  assert.equal(expense.status, 201, expense.text);
  const revenue = await call(env, "POST", ADMIN_PATH + "/revenues", {
    name: "Partner Setup Fee", category: "Onboarding", amountCents: 25000, entryDate: "2026-11-20", note: NOTE_MARKER,
  });
  assert.equal(revenue.status, 201, revenue.text);
  return env;
}

const TEAM_KEYS = ["managementFees", "managerPay", "period", "renterReimbursements", "retainedExtras", "summary", "today"];

beforeEach(() => resetTeamRateLimit());

describe("GET /api/portal/team/business-financials", () => {
  test("read token: 200, exactly the summary and four monthly rollups, no line items", async () => {
    const env = await seeded();
    const res = await team(env, READ, "GET", PATH + "?month=2026-11");
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.data!).sort(), TEAM_KEYS);
    assert.ok(!("expenses" in res.data!) && !("revenues" in res.data!));
    assert.doesNotMatch(res.text, new RegExp(MARKER + "|" + NOTE_MARKER + "|Partner Setup Fee"));
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.data!.period.kind, "month");
    assert.equal(res.data!.period.month, "2026-11");
    assert.deepEqual(res.data!.summary, {
      managementFeeCents: 6380,
      manualRevenueCents: 25000,
      retainedExtrasCents, 3000,
      renterReimbursementsCents: 4300,
      grossRevenueCents: 6380 + 3000 + 4300 + 25000,
      managerPayCents: 0,
      operatingExpensesCents: 12345,
      totalExpensesCents: 12345,
      netProfitCents: 6380 + 3000 + 4300 + 25000 - 12345,
    });
    assert.deepEqual(res.data!.managementFees.months, [{ month: "2026-11", feeCents: 6380 }]);
    assert.deepEqual(res.data!.managerPay.months, []);
    assert.deepEqual(res.data!.retainedExtras.months, [{ month: "2026-11", extrasCents: 3000 }]);
    assert.deepEqual(res.data!.renterReimbursements.months, [
      { month: "2026-11", turoCents: 4300, wheelbaseCents: 0, reimbursementCents: 4300 },
    ]);
  });

  test("the rollups equal the admin route's, key for key (no second copy of the math)", async () => {
    const env = await seeded();
    const admin = (await call(env, "GET", ADMIN_PATH + "?month=2026-11")).data as Record<string, any>;
    assert.ok(Array.isArray(admin.expenses) && Array.isArray(admin.revenues));
    const viaTeam = (await team(env, READ, "GET", PATH + "?month=2026-11")).data!;
    for (const key of TEAM_KEYS) assert.deepEqual(viaTeam[key], admin[key], key);
  });

  test("full token: 200", async () => {
    const env = await seeded();
    const res = await team(env, FULL, "GET", PATH);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.data!).sort(), TEAM_KEYS);
    assert.equal(res.data!.period.kind, "all");
  });

  test("period query: all, ytd, month, month wins, and invalid values answer 400", async () => {
    const env = await seeded();
    const all = await team(env, READ, "GET", PATH + "?period=all");
    assert.equal(all.status, 200);
    assert.equal(all.data!.period.kind, "all");
    assert.equal(all.data!.summary.retainedExtrasCents, 3000);
    const ytd = await team(env, READ, "GET", PATH + "?period=ytd");
    assert.equal(ytd.status, 200);
    assert.equal(ytd.data!.period.kind, "ytd");
    assert.equal(ytd.data!.period.start, ytd.data!.today.slice(0, 4) + "-01-01");
    const month = await team(env, READ, "GET", PATH + "?month=2026-11");
    assert.equal(month.data!.period.kind, "month");
    const other = await team(env, READ, "GET", PATH + "?month=2026-10");
    assert.equal(other.status, 200);
    assert.equal(other.data!.summary.retainedExtrasCents, 0);
    assert.deepEqual(other.data!.managementFees.months, []);
    const wins = await team(env, READ, "GET", PATH + "?period=ytd&month=2026-11");
    assert.equal(wins.data!.period.kind, "month");
    for (const bad of ["?period=weekly", "?period=2026", "?month=2026-13", "?month=11-2026", "?month=2026-1"]) {
      const res = await team(env, READ, "GET", PATH + bad);
      assert.equal(res.status, 400, bad);
      assert.equal(res.data!.error, "validation", bad);
    }
  });

  test("expense, payout and ops payout tokens: 403 and nothing is read", async () => {
    const env = await seeded();
    for (const [token, reason] of [
      [EXPENSE, "business_financials_scope"],
      [PAYOUT, "payout_token_scope"],
      [OPS, "payout_token_scope"],
    ] as const) {
      const res = await team(env, token, "GET", PATH);
      assert.equal(res.status, 403, reason);
      assert.equal(res.data!.error, "forbidden");
      assert.equal(res.data!.reason, reason);
      assert.doesNotMatch(res.text, /summary|managementFees/);
      // Refused before the agent-name check too.
      assert.equal((await team(env, token, "GET", PATH, { agent: null })).status, 403);
    }
  });

  test("unauthenticated, wrong-token and cookie-only requests: 401", async () => {
    const env = await seeded();
    assert.equal((await team(env, null, "GET", PATH)).status, 401);
    assert.equal((await team(env, "x".repeat(40), "GET", PATH)).status, 401);
    assert.equal((await team(env, "", "GET", PATH)).status, 401);
    const cookie = await team(env, null, "GET", PATH, { cookie: "session=abc123; portal_session=abc123" });
    assert.equal(cookie.status, 401);
    assert.doesNotMatch(cookie.text, /summary/);
  });

  test("missing, empty or control-character X-Agent-Name: 400 agent_name_required", async () => {
    const env = await seeded();
    for (const token of [FULL, READ]) {
      const none = await team(env, token, "GET", PATH, { agent: null });
      assert.equal(none.status, 400);
      assert.equal(none.data!.error, "agent_name_required");
      assert.equal((await team(env, token, "GET", PATH, { agent: "" })).status, 400);
      assert.equal((await team(env, token, "GET", PATH, { agent: "%00bad" })).status, 400);
    }
  });

  test("read-only: full token write methods answer 405 (Allow: GET), read token answers 403 read_only_token", async () => {
    const env = await seeded();
    const before = (await team(env, READ, "GET", PATH)).text;
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const full = await team(env, FULL, method, PATH);
      assert.equal(full.status, 405, method);
      assert.equal(full.data!.error, "method_not_allowed");
      assert.equal(full.headers.get("allow"), "GET");
      assert.equal(full.headers.get("set-cookie"), null);
      const read = await team(env, READ, method, PATH);
      assert.equal(read.status, 403, method);
      assert.equal(read.data!.error, "read_only_token");
    }
    assert.equal((await team(env, READ, "GET", PATH)).text, before, "nothing changed");
    const log = await call(env, "GET", "/api/portal/admin/cars");
    assert.equal(log.status, 200);
  });

  test("sub-paths do not exist", async () => {
    const env = await seeded();
    for (const rest of ["/expenses", "/revenues", "/anything"]) {
      assert.equal((await team(env, FULL, "GET", PATH + rest)).status, 404, rest);
    }
  });

  test("whoami lists business_financials:read for the read and full tokens only", async () => {
    const env = await seeded(();
    for (const [token, tokenScope] of [[FULL, "full"], [READ, "read"]] as const) {
      const who = await team(env, token, "GET", "/api/portal/team/whoami");
      assert.equal(who.status, 200);
      assert.equal(who.data!.tokenScope, tokenScope);
      assert.ok(String(who.data!.scope).split(",").includes("business_financials:read"), tokenScope);
    }
    assert.ok(TEAM_SCOPES.full.split(",").includes("business_financials:read"));
    assert.ok(TEAM_SCOPES.read.split(",").includes("business_financials:read"));
    for (const scope of ["expense", "payout", "ops_payout"] as const) {
      assert.ok(!TEAM_SCOPES[scope].includes("business_financials"), scope);
    }
  });

  test("a team API with no PORTAL_TEAM_TOKEN stays disabled (404)", async () => {
    const env = devEnv(PANAMERICA);
    assert.equal((await team(env, READ, "GET", PATH)).status, 404);
  });
 });
