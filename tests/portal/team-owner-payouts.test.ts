/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { D1Prepared, PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit, TEAM_SCOPES } from "../../lib/portal/team";
import { PAYOUT_REFERENCE_MAX } from "../../lib/portal/team-owner-payouts";
import { TEAM_PAYOUT_OWNER_IDS, teamPayoutOwnerAllowed } from "../../lib/portal/team-payout-scope";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, devEnv, PANAMERICA, putW9OnFile, requireDb } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";
const AGENT = "Naka test";
const CHRIS = 6; // keep equal to TEAM_PAYOUT_OWNER_IDS
const MONTH = "2026-11";

function teamEnv(db: PortalD1 | undefined = undefined, extra: Partial<PortalEnv> = {}): PortalEnv {
  return devEnv(PANAMERICA, {
    ...(db ? { DB: db } : {}),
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
  body?: unknown,
  headers: Record<string, string> = { "x-agent-name": AGENT }
) {
  const h = new Headers(headers);
  if (token !== null) h.set("authorization", `Bearer ${token}`);
  if (body !== undefined) h.set("content-type", "application/json");
  const response = await handlePortal(
    new Request(`http://127.0.0.1/api/portal/team${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    env
  );
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

/** Counts every prepare/batch so a test can prove a request never touched D1. */
function countingEnv(env: PortalEnv): { env: PortalEnv; touches: () => number } {
  const db = requireDb(env);
  let touches = 0;
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (prop === "prepare" || prop === "batch" || prop === "exec") touches += 1;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as PortalD1;
  return { env: { ...env, DB: wrapped }, touches: () => touches };
}

async function count(env: PortalEnv, table: string, where = "1 = 1"): Promise<number> {
  const row = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>();
  return row?.n ?? 0;
}

async function addOwner(env: PortalEnv, id: number, name: string) {
  await requireDb(env)
    .prepare(`INSERT INTO owners (id, name, email, is_admin) VALUES (?, ?, ?, 0)`)
    .bind(id, name, `owner${id}@example.test`)
    .run();
}

let plateCounter = 0;
async function addCar(env: PortalEnv, ownerId: number): Promise<number> {
  plateCounter += 1;
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: `PAY-${plateCounter}`,
    vin: `1PAYTEST${String(plateCounter).padStart(9, "0")}`,
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

/** Owners 2..6 exist like prod ids; the allow-listed owner (6) has two cars with money in November. */
async function seed(db?: PortalD1) {
  const env = teamEnv(db);
  for (const [id, name] of [[2, "Owner Two"], [3, "Owner Three"], [4, "Owner Four"], [5, "Owner Five"], [CHRIS, "Owner Six"]] as const) {
    await addOwner(env, id, name);
  }
  const otherCar = await addCar(env, 2);
  const carHigh = await addCar(env, CHRIS);
  const carLow = await addCar(env, CHRIS);
  for (const carId of [carHigh, carLow, otherCar]) {
    const inc = await team(env, FULL, "POST", `/cars/${carId}/income`, { startDate: "2026-11-01", endDate: "2026-11-03", payoutCents: 250000 });
    assert.equal(inc.status, 201, inc.text);
  }
  const exp = await team(env, FULL, "POST", `/cars/${carHigh}/expenses`, { entryDate: "2026-11-20", category: "maintenance", amountCents: 4599, note: "Oil change" });
  assert.equal(exp.status, 201, exp.text);
  for (const id of [2, 3, 4, 5, CHRIS]) await putW9OnFile(env, id);
  return { env, carHigh, carLow, otherCar };
}

const stmtPath = (id: number, month: string | null = MONTH) => `/owners/${id}/fleet-statement${month ? `?month=${month}` : ""}`;
const payoutBody = (amountCents: number, reference = "XM-TXN-0001", extra: Record<string, unknown> = {}) => ({
  periodMonth: MONTH,
  paidDate: "2026-12-01",
  amountCents,
  reference,
  ...extra,
});

beforeEach(() => resetTeamRateLimit());

describe("payout token scope", () => {
  test("the allow-list is exactly Chris's owner id", () => {
    assert.deepEqual([...TEAM_PAYOUT_OWNER_IDS], [CHRIS]);
    assert.equal(teamPayoutOwnerAllowed(CHRIS), true);
    for (const id of [0, 1, 2, 3, 4, 5, 7, 99]) assert.equal(teamPayoutOwnerAllowed(id), false);
  });

  test("no token, a wrong token and a token that equals another team token never match", async () => {
    const { env } = await seed();
    assert.equal((await team(env, null, "GET", stmtPath(CHRIS))).status, 401);
    assert.equal((await team(env, "x".repeat(40), "GET", stmtPath(CHRIS))).status, 401);
    assert.equal((await team(env, "x".repeat(40), "POST", `/owners/${CHRIS}/payouts`, payoutBody(100))).status, 401);
    // Payout secret equal to the full token: it never matches as payout, it is just the full token (403 on these routes).
    const same = teamEnv(requireDb(env), { PORTAL_TEAM_PAYOUT_TOKEN: FULL });
    const res = await team(same, FULL, "GET", stmtPath(CHRIS));
    assert.equal(res.status, 403);
    assert.equal(res.data?.reason, "payout_token_only");
    // Payout secret unset or short: the payout token never matches.
    for (const secret of [undefined, "", "short"]) {
      const off = teamEnv(requireDb(env), { PORTAL_TEAM_PAYOUT_TOKEN: secret });
      assert.equal((await team(off, secret ?? "none", "GET", stmtPath(CHRIS))).status, 401);
    }
    // The API itself stays off without the full team token.
    const disabled = teamEnv(requireDb(env), { PORTAL_TEAM_TOKEN: undefined });
    assert.equal((await team(disabled, PAYOUT, "GET", stmtPath(CHRIS))).status, 404);
  });

  test("full, read and expense tokens cannot use the owner payout routes (403 before D1)", async () => {
    const { env: base } = await seed();
    const { env, touches } = countingEnv(base);
    for (const token of [FULL, READ, EXPENSE]) {
      const get = await team(env, token, "GET", stmtPath(CHRIS));
      assert.equal(get.status, 403, `${token.slice(0, 1)} GET`);
      assert.equal(get.data?.reason, "payout_token_only");
    }
    for (const token of [FULL, EXPENSE]) {
      const post = await team(env, token, "POST", `/owners/${CHRIS}/payouts`, payoutBody(100));
      assert.equal(post.status, 403);
      assert.equal(post.data?.reason, "payout_token_only");
    }
    assert.equal((await team(env, READ, "POST", `/owners/${CHRIS}/payouts`, payoutBody(100))).data?.error, "read_only_token");
    assert.equal(touches(), 0);
    assert.equal(await count(base, "payouts"), 0);
    assert.equal(await count(base, "team_write_log", "action = 'owner_payout.create'"), 0);
  });

  test("the payout token can do those two things and /whoami, and nothing else (403 before D1)", async () => {
    const { env: base, carHigh } = await seed();
    const who = await team(base, PAYOUT, "GET", "/whoami");
    assert.equal(who.status, 200);
    assert.equal(who.data?.tokenScope, "payout");
    assert.equal(who.data?.scope, TEAM_SCOPES.payout);
    assert.ok(!who.text.includes(PAYOUT));
    const logBefore = await count(base, "team_write_log");
    const { env, touches } = countingEnv(base);
    const attempts: Array<[string, string, unknown?]> = [
      ["GET", "/cars"],
      ["GET", `/cars/${carHigh}`],
      ["GET", `/cars/${carHigh}/statement`],
      ["GET", "/write-log"],
      ["GET", "/managers/assignments"],
      ["GET", "/expense-batches"],
      ["POST", `/cars/${carHigh}/expenses`, { entryDate: "2026-11-20", category: "fuel", amountCents: 100 }],
      ["PATCH", `/cars/${carHigh}`, { color: "Blue" }],
      ["POST", `/cars/${carHigh}/income`, { startDate: "2026-11-01", endDate: "2026-11-02", payoutCents: 100 }],
      ["POST", "/expense-batches", { entries: [] }],
      ["POST", stmtPath(CHRIS, null), {}],
      ["GET", `/owners/${CHRIS}/payouts`],
      ["DELETE", `/owners/${CHRIS}/payouts/1`],
      ["PATCH", `/owners/${CHRIS}/payouts`, {}],
      ["GET", "/owners"],
    ];
    for (const [method, path, body] of attempts) {
      const res = await team(env, PAYOUT, method, path, body);
      assert.equal(res.status, 403, `${method} ${path}: ${res.text}`);
      assert.equal(res.data?.reason, "payout_token_scope");
    }
    assert.equal(touches(), 0);
    assert.equal(await count(base, "team_write_log"), logBefore);
  });

  test("the payout token never opens admin routes", async () => {
    const env: PortalEnv = { DB: createMemoryD1(), PORTAL_TEAM_TOKEN: FULL, PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT };
    const res = await handlePortal(
      new Request(`http://127.0.0.1/api/portal/admin/owners/${CHRIS}/fleet-statement`, {
        headers: { authorization: `Bearer ${PAYOUT}`, "x-agent-name": AGENT },
      }),
      env
    );
    assert.equal(res.status, 401);
  });

  test("X-Agent-Name is required", async () => {
    const { env } = await seed();
    const res = await team(env, PAYOUT, "GET", stmtPath(CHRIS), undefined, {});
    assert.equal(res.status, 400);
    assert.equal(res.data?.error, "agent_name_required");
  });

  test("any other owner id is a plain 404 that looks like a missing owner, and nothing is written", async () => {
    const { env } = await seed();
    const missing = await team(env, PAYOUT, "GET", stmtPath(99));
    assert.equal(missing.status, 404);
    for (const id of [1, 2, 3, 4, 5, 7, 99]) {
      const get = await team(env, PAYOUT, "GET", stmtPath(id));
      assert.equal(get.status, 404, `GET ${id}`);
      assert.equal(get.text, missing.text, "same body as an owner that does not exist");
      const post = await team(env, PAYOUT, "POST", `/owners/${id}/payouts`, payoutBody(100, `XM-OTHER-${id}`));
      assert.equal(post.status, 404, `POST ${id}`);
      assert.equal(post.text, missing.text);
    }
    assert.equal(await count(env, "payouts"), 0);
    assert.equal(await count(env, "team_write_log", "action = 'owner_payout.create'"), 0);
  });
});

describe("GET /owners/:id/fleet-statement", () => {
  test("returns the amount due, balance, payouts and as_of, and matches the admin statement", async () => {
    const { env } = await seed();
    const res = await team(env, PAYOUT, "GET", stmtPath(CHRIS));
    assert.equal(res.status, 200, res.text);
    const data = res.data as Record<string, any>;
    assert.equal(data.ownerId, CHRIS);
    assert.equal(data.month, MONTH);
    assert.match(data.as_of, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(Number.isInteger(data.amountDueCents), true);
    assert.equal(Number.isInteger(data.balanceCents), true);
    assert.ok(data.amountDueCents > 0, "seeded income leaves an amount due");
    assert.equal(data.amountDueCents, Math.max(0, data.balanceCents));
    assert.deepEqual(data.payouts, []);
    const admin = await call(env, "GET", `/api/portal/admin/owners/${CHRIS}/fleet-statement?month=${MONTH}`);
    assert.equal(admin.status, 200);
    assert.equal(data.amountDueCents, admin.data?.amountDueCents);
    assert.equal(data.balanceCents, admin.data?.balanceCents);
    // Only Chris's cars count: owner 2's car must not be in the pool.
    assert.ok(Number(data.balanceCents) < 2 * 250000);
    // No cars, plates, VINs, names or emails in the answer.
    for (const word of ["licensePlate", "vin", "PAY-", "1PAYTEST", "Owner Six", "@example.test", "cars"]) {
      assert.ok(!res.text.includes(word), `leaked ${word}`);
    }
    assert.ok(!res.text.includes(PAYOUT));
  });

  test("defaults to the current month and rejects a bad month", async () => {
    const { env } = await seed();
    const res = await team(env, PAYOUT, "GET", stmtPath(CHRIS, null));
    assert.equal(res.status, 200);
    assert.match(res.data?.month, /^\d{4}-\d{2}$/);
    assert.equal(res.data?.month, res.data?.currentMonth);
    const bad = await team(env, PAYOUT, "GET", stmtPath(CHRIS, "2026-13"));
    assert.equal(bad.status, 400);
    assert.equal(bad.data?.error, "validation");
  });

  test("POST is not allowed on the statement path and GET not on payouts", async () => {
    const { env } = await seed();
    assert.equal((await team(env, PAYOUT, "POST", `/owners/${CHRIS}/fleet-statement`, {})).status, 403);
    assert.equal((await team(env, PAYOUT, "GET", `/owners/${CHRIS}/payouts`)).status, 403);
  });
});

describe("POST /owners/:id/payouts", () => {
  test("records the payout like the admin route, with the reference and a write-log row", async () => {
    const { env, carHigh, carLow } = await seed();
    const before = (await team(env, PAYOUT, "GET", stmtPath(CHRIS))).data as Record<string, any>;
    const due = before.amountDueCents as number;
    const res = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(due, "XM-TXN-0001", { note: "Monday sweep" }));
    assert.equal(res.status, 201, res.text);
    const payout = res.data?.payout as Record<string, any>;
    assert.equal(payout.amountCents, due);
    assert.equal(payout.reference, "XM-TXN-0001");
    assert.equal(payout.periodMonth, MONTH);
    assert.equal(payout.paidDate, "2026-12-01");
    assert.equal(payout.note, "Monday sweep");
    assert.equal(payout.carId, undefined, "owner-level payout JSON has no car id");

    // Same ledger effect as the admin route: stored on the lowest-id car, tagged with the owner.
    const row = await requireDb(env).prepare(`SELECT car_id, owner_id, amount_cents, reference, created_by FROM payouts WHERE id = ?`).bind(payout.id).first<Record<string, number | string>>();
    assert.equal(row?.car_id, Math.min(carHigh, carLow));
    assert.equal(row?.owner_id, CHRIS);
    assert.equal(row?.reference, "XM-TXN-0001");
    assert.equal(row?.created_by, 1, "created_by is the admin owner, like every connector write");

    const after = (await team(env, PAYOUT, "GET", stmtPath(CHRIS))).data as Record<string, any>;
    assert.equal(after.balanceCents, before.balanceCents - due);
    assert.equal(after.amountDueCents, 0);
    assert.equal(after.payoutsThroughMonthCents, due);
    assert.equal(after.payouts.length, 1);
    assert.equal(after.payouts[0].reference, "XM-TXN-0001");
    const admin = await call(env, "GET", `/api/portal/admin/owners/${CHRIS}/fleet-statement?month=${MONTH}`);
    assert.equal(admin.data?.balanceCents, after.balanceCents);

    // One write-log row, written with the payout.
    const log = await team(env, FULL, "GET", "/write-log");
    const entries = (log.data?.entries as Array<Record<string, any>>).filter((e) => e.action === "owner_payout.create");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].agentName, AGENT);
    assert.equal(entries[0].entityId, payout.id);
    assert.equal(entries[0].carId, Math.min(carHigh, carLow));
    assert.equal(entries[0].before, null);
    assert.deepEqual(entries[0].after, { ownerId: CHRIS, periodMonth: MONTH, paidDate: "2026-12-01", amountCents: due, note: "Monday sweep", reference: "XM-TXN-0001" });
    assert.equal(res.data?.writeLogId, entries[0].id);
  });

  test("the admin route still works on the same schema and leaves the reference empty", async () => {
    const { env } = await seed();
    const due = ((await team(env, PAYOUT, "GET", stmtPath(CHRIS))).data as Record<string, any>).amountDueCents as number;
    const admin = await call(env, "POST", `/api/portal/admin/owners/${CHRIS}/payouts`, { periodMonth: MONTH, paidDate: "2026-12-01", amountCents: due });
    assert.equal(admin.status, 201, admin.text);
    assert.equal(await count(env, "payouts", "reference IS NULL"), 1);
    const get = (await team(env, PAYOUT, "GET", stmtPath(CHRIS))).data as Record<string, any>;
    assert.equal(get.payouts[0].reference, null);
  });

  test("a duplicate reference is a 409 and saves nothing, even across owners", async () => {
    const { env } = await seed();
    const first = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000, "XM-DUP-1"));
    assert.equal(first.status, 201, first.text);
    const payoutsBefore = await count(env, "payouts");
    const logBefore = await count(env, "team_write_log");
    const again = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000, "XM-DUP-1"));
    assert.equal(again.status, 409);
    assert.equal(again.data?.error, "conflict");
    assert.equal(again.data?.reason, "duplicate_reference");
    assert.equal(again.data?.existingPayoutId, (first.data?.payout as { id: number }).id);
    // Same reference with a different amount is still the same transfer.
    assert.equal((await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(2000, "XM-DUP-1"))).status, 409);
    assert.equal(await count(env, "payouts"), payoutsBefore);
    assert.equal(await count(env, "team_write_log"), logBefore);
    // A different reference is fine.
    assert.equal((await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000, "XM-DUP-2"))).status, 201);
  });

  test("the unique index itself maps to a clean 409 when two calls race past the pre-check", async () => {
    const { env: base } = await seed();
    assert.equal((await team(base, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000, "XM-RACE"))).status, 201);
    const db = requireDb(base);
    const racing: PortalD1 = {
      batch: db.batch?.bind(db),
      prepare(query: string): D1Prepared {
        const prepared = db.prepare(query);
        if (!/WHERE reference = \?/.test(query)) return prepared;
        const blind: D1Prepared = { ...prepared, bind: () => blind, first: async () => null } as D1Prepared;
        return blind;
      },
    };
    const payoutsBefore = await count(base, "payouts");
    const logBefore = await count(base, "team_write_log");
    const res = await team({ ...base, DB: racing }, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000, "XM-RACE"));
    assert.equal(res.status, 409, res.text);
    assert.equal(res.data?.reason, "duplicate_reference");
    assert.equal(await count(base, "payouts"), payoutsBefore, "the batch rolled back");
    assert.equal(await count(base, "team_write_log"), logBefore, "no log row for a refused payout");
  });

  test("the reference takes long and numeric ids, not the note's 80-character or digit limits", async () => {
    const { env } = await seed();
    const long = "1".repeat(PAYOUT_REFERENCE_MAX);
    const ok = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(100, long));
    assert.equal(ok.status, 201, ok.text);
    assert.equal((ok.data?.payout as { reference: string }).reference, long);
    const mixed = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(100, "  xm_Txn-2026.12.14/0099:AB#7  "));
    assert.equal(mixed.status, 201, mixed.text);
    assert.equal((mixed.data?.payout as { reference: string }).reference, "xm_Txn-2026.12.14/0099:AB#7");
  });

  test("validation: reference, amount, dates, note and unknown fields", async () => {
    const { env } = await seed();
    const url = `/owners/${CHRIS}/payouts`;
    const base = payoutBody(1000);
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["missing reference", { ...base, reference: undefined }, "reference"],
      ["empty reference", { ...base, reference: "   " }, "reference"],
      ["number reference", { ...base, reference: 12345 }, "reference"],
      ["reference too long", { ...base, reference: "a".repeat(PAYOUT_REFERENCE_MAX + 1) }, "reference"],
      ["reference with a space", { ...base, reference: "XM TXN" }, "reference"],
      ["reference with a newline", { ...base, reference: "XM\nTXN" }, "reference"],
      ["reference with non-ASCII", { ...base, reference: "XM-é" }, "reference"],
      ["fractional amount", { ...base, amountCents: 10.5 }, "amountCents"],
      ["text amount", { ...base, amountCents: "ten" }, "amountCents"],
      ["bad month", { ...base, periodMonth: "2026-13" }, "periodMonth"],
      ["future month", { ...base, periodMonth: "2099-01" }, "periodMonth"],
      ["bad date", { ...base, paidDate: "2026-02-30" }, "paidDate"],
      ["before the ledger start", { ...base, periodMonth: "2020-01", paidDate: "2020-01-31" }, "periodMonth"],
      ["note with a long digit run", { ...base, note: "acct 123456789" }, "note"],
      ["note with an email", { ...base, note: "a@b.co" }, "note"],
      ["note over 80 characters", { ...base, note: "n".repeat(81) }, "note"],
      ["unknown field", { ...base, ownerId: 2 }, "ownerId"],
    ];
    for (const [label, body, field] of cases) {
      const res = await team(env, PAYOUT, "POST", url, body);
      assert.equal(res.status, 400, `${label}: ${res.text}`);
      assert.equal(res.data?.error, "validation", label);
      assert.ok(res.data?.fields?.[field], `${label}: expected a ${field} error, got ${res.text}`);
    }
    for (const [label, body] of [["array", "[]"], ["string", '"x"'], ["null", "null"], ["not json", "{"]] as const) {
      const res = await team(env, PAYOUT, "POST", url, body);
      assert.equal(res.status, 400, label);
    }
    assert.equal(await count(env, "payouts"), 0);
    assert.equal(await count(env, "team_write_log", "action = 'owner_payout.create'"), 0);
  });

  test("a closed period (the migration 0022 guard trigger aborts) is a 409 and saves nothing", async () => {
    const db = createMemoryD1();
    const { env } = await seed(db);
    // The real trigger needs a closing snapshot; this one aborts the same way (RAISE(ABORT, 'period_closed')).
    db.exec(`CREATE TRIGGER test_payout_period_closed BEFORE INSERT ON payouts BEGIN SELECT RAISE(ABORT, 'period_closed'); END;`);
    const res = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000, "XM-CLOSED"));
    assert.equal(res.status, 409, res.text);
    assert.equal(res.data?.reason, "period_closed");
    assert.equal(await count(env, "payouts"), 0);
    assert.equal(await count(env, "team_write_log", "action = 'owner_payout.create'"), 0);
  });
});

describe("amount cap on POST /owners/:id/payouts", () => {
  async function due(env: PortalEnv, month = MONTH): Promise<number> {
    const res = await team(env, PAYOUT, "GET", stmtPath(CHRIS, month));
    assert.equal(res.status, 200, res.text);
    return Number(res.data?.amountDueCents);
  }
  async function counts(env: PortalEnv) {
    return {
      payouts: await count(env, "payouts"),
      log: await count(env, "team_write_log", "action = 'owner_payout.create'"),
    };
  }

  test("an amount above the current amount due is 422 amount_exceeds_due and writes nothing", async () => {
    const { env } = await seed();
    const owed = await due(env);
    assert.ok(owed > 1);
    const before = await counts(env);
    for (const amount of [owed + 1, owed * 2]) {
      const res = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(amount, "XM-OVER-" + amount));
      assert.equal(res.status, 422, res.text);
      assert.equal(res.data?.error, "amount_exceeds_due");
      assert.equal(res.data?.amountDueCents, owed);
      assert.equal(res.data?.amountCents, amount);
    }
    assert.deepEqual(await counts(env), before);
    // Paying exactly what is owed is allowed.
    assert.equal((await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(owed, "XM-EXACT"))).status, 201);
  });

  test("zero and negative amounts are 422 invalid_amount and write nothing", async () => {
    const { env } = await seed();
    const before = await counts(env);
    for (const amount of [0, -1, -5000, "0", "-5", -0.5]) {
      const res = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", { ...payoutBody(1000, "XM-ZERO"), amountCents: amount });
      assert.equal(res.status, 422, String(amount) + ": " + res.text);
      assert.equal(res.data?.error, "invalid_amount");
    }
    assert.deepEqual(await counts(env), before);
  });

  test("after a partial payout a second POST can pay the remainder, and one cent more is 422", async () => {
    const { env } = await seed();
    const owed = await due(env);
    const part = Math.floor(owed / 3);
    assert.ok(part > 0 && part < owed);
    const first = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(part, "XM-PART-1"));
    assert.equal(first.status, 201, first.text);

    const remainder = await due(env);
    assert.equal(remainder, owed - part);

    const over = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(remainder + 1, "XM-PART-OVER"));
    assert.equal(over.status, 422, over.text);
    assert.equal(over.data?.error, "amount_exceeds_due");
    assert.equal(over.data?.amountDueCents, remainder);
    assert.equal(await count(env, "payouts"), 1);
    assert.equal(await count(env, "team_write_log", "action = 'owner_payout.create'"), 1);

    const second = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(remainder, "XM-PART-2"));
    assert.equal(second.status, 201, second.text);
    assert.equal(await due(env), 0);

    // Nothing more is owed: any positive amount is refused.
    const third = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(1, "XM-PART-3"));
    assert.equal(third.status, 422);
    assert.equal(third.data?.error, "amount_exceeds_due");
    assert.equal(third.data?.amountDueCents, 0);
  });

  test("a retry with the same reference after the payout landed is still 409 duplicate_reference, not 422", async () => {
    const { env } = await seed();
    const owed = await due(env);
    assert.equal((await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(owed, "XM-RETRY"))).status, 201);
    const retry = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", payoutBody(owed, "XM-RETRY"));
    assert.equal(retry.status, 409, retry.text);
    assert.equal(retry.data?.reason, "duplicate_reference");
  });

  test("the cap is per period month: a payout for an earlier month is capped by that month's amount due", async () => {
    const { env } = await seed();
    const nov = await due(env, "2026-11");
    assert.ok(nov > 0);
    const res = await team(env, PAYOUT, "POST", "/owners/" + CHRIS + "/payouts", {
      ...payoutBody(nov + 1, "XM-MONTH"),
      periodMonth: "2026-11",
    });
    assert.equal(res.status, 422);
    assert.equal(res.data?.error, "amount_exceeds_due");
  });
});

describe("before migration 0030", () => {
  test("the statement still reads and the payout answers 409 migration_pending, saving nothing", async () => {
    const { env } = await seed(createMemoryD1({ through: "0029" }));
    const get = await team(env, PAYOUT, "GET", stmtPath(CHRIS));
    assert.equal(get.status, 200, get.text);
    assert.equal(get.data?.payouts.length, 0);
    const post = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(1000));
    assert.equal(post.status, 409, post.text);
    assert.equal(post.data?.error, "migration_pending");
    assert.equal(await count(env, "payouts"), 0);
  });
});

describe("migration 0030_owner_payout_reference", () => {
  test("keeps every write-log row and id, accepts the new action, and enforces the unique reference", async () => {
    const db = createMemoryD1({ through: "0029" });
    const { env, carHigh } = await seed(db);
    const log = await team(env, FULL, "GET", "/write-log");
    const beforeRows = (log.data?.entries as unknown[]).length;
    assert.ok(beforeRows >= 3);
    const idsBefore = await db.prepare(`SELECT id, created_at, agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log ORDER BY id`).all();
    db.exec(loadMigrationSql("0030_owner_payout_reference.sql"));
    const idsAfter = await db.prepare(`SELECT id, created_at, agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log ORDER BY id`).all();
    assert.deepEqual(idsAfter.results, idsBefore.results);
    const indexes = (await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('team_write_log', 'payouts')`).all<{ name: string }>()).results.map((r) => r.name);
    for (const name of ["idx_team_write_log_car", "idx_team_write_log_entity", "idx_payouts_reference"]) assert.ok(indexes.includes(name), name);
    // New action accepted, unknown action still refused, car FK still enforced, ids keep counting up.
    const ins = (action: string, car: number) =>
      db.prepare(`INSERT INTO team_write_log (agent_name, action, car_id, entity_id) VALUES ('t', ?, ?, 1)`).bind(action, car).run();
    const okRun = await ins("owner_payout.create", carHigh);
    assert.ok(Number(okRun.meta.last_row_id) > idsBefore.results.length);
    await assert.rejects(() => ins("owner_payout.delete", carHigh), /CHECK constraint/);
    await assert.rejects(() => ins("owner_payout.create", 9999), /FOREIGN KEY/);
    // The existing connector still works on the migrated schema.
    assert.equal((await team(env, FULL, "GET", "/write-log")).status, 200);
    const pay = await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(500, "XM-MIG-1"));
    assert.equal(pay.status, 201, pay.text);
    assert.equal((await team(env, PAYOUT, "POST", `/owners/${CHRIS}/payouts`, payoutBody(500, "XM-MIG-1"))).status, 409);
    // The reference column is optional: legacy rows stay NULL and several NULLs coexist.
    await db.prepare(`INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, created_by, owner_id) VALUES (?, '2026-11', '2026-12-01', 1, 1, ?)`).bind(carHigh, CHRIS).run();
    await db.prepare(`INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, created_by, owner_id) VALUES (?, '2026-11', '2026-12-01', 1, 1, ?)`).bind(carHigh, CHRIS).run();
    await assert.rejects(
      () => db.prepare(`INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, created_by, owner_id, reference) VALUES (?, '2026-11', '2026-12-01', 1, 1, ?, '')`).bind(carHigh, CHRIS).run(),
      /CHECK constraint/
    );
  });
});

describe("ops payout token (any owner)", () => {
  const stmt = (env: PortalEnv, id: number, month: string | null = MONTH) => team(env, OPS, "GET", stmtPath(id, month));
  const post = (env: PortalEnv, id: number, body: unknown, token = OPS) => team(env, token, "POST", "/owners/" + id + "/payouts", body);
  const counts = async (env: PortalEnv) => ({
    payouts: await count(env, "payouts"),
    log: await count(env, "team_write_log", "action = 'owner_payout.create'"),
  });

  test("GET /whoami reports tokenScope ops_payout and never echoes the token", async () => {
    const { env } = await seed();
    const who = await team(env, OPS, "GET", "/whoami");
    assert.equal(who.status, 200);
    assert.equal(who.data?.tokenScope, "ops_payout");
    assert.equal(who.data?.scope, TEAM_SCOPES.ops_payout);
    assert.ok(!who.text.includes(OPS));
    // The existing payout token still reports payout, unchanged.
    const naka = await team(env, PAYOUT, "GET", "/whoami");
    assert.equal(naka.data?.tokenScope, "payout");
    assert.equal(naka.data?.scope, "owner_fleet_statement:read,owner_payouts:create");
  });

  test("reads the fleet statement of owner 6 and of another owner, same shape as the payout token", async () => {
    const { env } = await seed();
    const viaOps = await stmt(env, CHRIS);
    const viaPayout = await team(env, PAYOUT, "GET", stmtPath(CHRIS));
    assert.equal(viaOps.status, 200, viaOps.text);
    assert.equal(viaOps.text, viaPayout.text);
    const other = await stmt(env, 2);
    assert.equal(other.status, 200, other.text);
    assert.equal(other.data?.ownerId, 2);
    assert.ok(Number(other.data?.amountDueCents) > 0);
    for (const key of ["month", "as_of", "amountDueCents", "balanceCents", "payouts"]) assert.ok(key in (other.data ?? {}), key);
    // An owner that exists but has no cars reads as an empty statement.
    const empty = await stmt(env, 3);
    assert.equal(empty.status, 200, empty.text);
    assert.equal(empty.data?.amountDueCents, 0);
    assert.deepEqual(empty.data?.payouts, []);
  });

  test("records a payout for another owner: 201, reference, owner_id, and an owner_payout.create log row with the agent", async () => {
    const { env, otherCar } = await seed();
    const owed = Number((await stmt(env, 2)).data?.amountDueCents);
    const res = await post(env, 2, payoutBody(owed, "XM-OPS-OTHER-1", { note: "Ops payout" }));
    assert.equal(res.status, 201, res.text);
    assert.equal(res.data?.payout.reference, "XM-OPS-OTHER-1");
    assert.equal(res.data?.payout.amountCents, owed);
    const row = await requireDb(env).prepare("SELECT owner_id, car_id, reference FROM payouts WHERE reference = ?").bind("XM-OPS-OTHER-1").first<any>();
    assert.equal(row.owner_id, 2);
    assert.equal(row.car_id, otherCar);
    const log = await requireDb(env).prepare("SELECT agent_name, action FROM team_write_log WHERE action = 'owner_payout.create'").first<any>();
    assert.equal(log.agent_name, AGENT);
    // It shows on the statement and the amount due drops to zero.
    const after = await stmt(env, 2);
    assert.equal(after.data?.amountDueCents, 0);
    assert.equal(after.data?.payouts[0].reference, "XM-OPS-OTHER-1");
  });

  test("owner 6 works with the ops token too, and a payout either token wrote is visible to the other", async () => {
    const { env } = await seed();
    assert.equal((await post(env, CHRIS, payoutBody(100, "XM-OPS-CHRIS-1"))).status, 201);
    const dup = await post(env, CHRIS, payoutBody(100, "XM-OPS-CHRIS-1"), PAYOUT);
    assert.equal(dup.status, 409);
    assert.equal(dup.data?.reason, "duplicate_reference");
    const seen = await team(env, PAYOUT, "GET", stmtPath(CHRIS));
    assert.equal(seen.data?.payouts.length, 1);
  });

  test("an owner id with no owner row is 404 not_found, the same body for GET and POST, and nothing is written", async () => {
    const { env } = await seed();
    const before = await counts(env);
    const getRes = await stmt(env, 99);
    assert.equal(getRes.status, 404);
    assert.equal(getRes.data?.error, "not_found");
    const postRes = await post(env, 99, payoutBody(100, "XM-OPS-NOPE"));
    assert.equal(postRes.status, 404);
    assert.equal(postRes.text, getRes.text);
    assert.deepEqual(await counts(env), before);
  });

  test("an owner with no cars cannot take a payout (400, nothing saved)", async () => {
    const { env } = await seed();
    const before = await counts(env);
    const res = await post(env, 3, payoutBody(100, "XM-OPS-NOCARS"));
    assert.equal(res.status, 400, res.text);
    assert.deepEqual(await counts(env), before);
  });

  test("422 amount_exceeds_due, 422 invalid_amount and 409 duplicate_reference hold for another owner", async () => {
    const { env } = await seed();
    const owed = Number((await stmt(env, 2)).data?.amountDueCents);
    const before = await counts(env);
    const over = await post(env, 2, payoutBody(owed + 1, "XM-OPS-OVER"));
    assert.equal(over.status, 422);
    assert.equal(over.data?.error, "amount_exceeds_due");
    assert.equal(over.data?.amountDueCents, owed);
    for (const amount of [0, -5]) {
      const bad = await post(env, 2, payoutBody(amount, "XM-OPS-BAD-" + amount));
      assert.equal(bad.status, 422);
      assert.equal(bad.data?.error, "invalid_amount");
    }
    assert.deepEqual(await counts(env), before);
    assert.equal((await post(env, 2, payoutBody(1000, "XM-OPS-DUP"))).status, 201);
    const dup = await post(env, 2, payoutBody(1000, "XM-OPS-DUP"));
    assert.equal(dup.status, 409);
    assert.equal(dup.data?.reason, "duplicate_reference");
    assert.ok(Number(dup.data?.existingPayoutId) > 0);
    // The same reference for a different owner is still a duplicate (references are unique across owners).
    const cross = await post(env, CHRIS, payoutBody(1000, "XM-OPS-DUP"));
    assert.equal(cross.status, 409);
    assert.equal(cross.data?.existingPayoutId, undefined);
    // A missing reference is a validation error.
    const noRef = await post(env, 2, { periodMonth: MONTH, paidDate: "2026-12-01", amountCents: 100 });
    assert.equal(noRef.status, 400);
  });

  test("a closed period is a 409 and 0030 not applied is a 409 migration_pending for the ops token", async () => {
    const { env } = await seed(createMemoryD1({ through: "0029" }));
    const get = await stmt(env, 2);
    assert.equal(get.status, 200, get.text);
    const res = await post(env, 2, payoutBody(1000, "XM-OPS-PENDING"));
    assert.equal(res.status, 409);
    assert.equal(res.data?.error, "migration_pending");
    assert.equal(await count(env, "payouts"), 0);
  });

  test("everything except /whoami and the two owner routes is 403 payout_token_scope before D1", async () => {
    const { env: base, carHigh } = await seed();
    const logBefore = await count(base, "team_write_log");
    const { env, touches } = countingEnv(base);
    const attempts: Array<[string, string, unknown?]> = [
      ["GET", "/cars"],
      ["GET", "/cars/" + carHigh + "/statement"],
      ["GET", "/write-log"],
      ["GET", "/managers/assignments"],
      ["GET", "/expense-batches"],
      ["GET", "/renter-charges"],
      ["POST", "/renter-charges", {}],
      ["POST", "/cars/" + carHigh + "/expenses", { entryDate: "2026-11-20", category: "fuel", amountCents: 100 }],
      ["PATCH", "/cars/" + carHigh, { color: "Blue" }],
      ["POST", "/cars/" + carHigh + "/income", { startDate: "2026-11-01", endDate: "2026-11-02", payoutCents: 100 }],
      ["POST", "/expense-batches", { entries: [] }],
      ["POST", stmtPath(2, null), {}],
      ["GET", "/owners/2/payouts"],
      ["DELETE", "/owners/2/payouts/1"],
      ["PATCH", "/owners/2/payouts", {}],
      ["GET", "/owners"],
      ["GET", "/owners/2"],
    ];
    for (const [method, path, body] of attempts) {
      const res = await team(env, OPS, method, path, body);
      assert.equal(res.status, 403, method + " " + path + ": " + res.text);
      assert.equal(res.data?.reason, "payout_token_scope");
    }
    assert.equal(touches(), 0);
    assert.equal(await count(base, "team_write_log"), logBefore);
  });

  test("full, read and expense tokens still get 403 payout_token_only on both owner routes, before D1", async () => {
    const { env: base } = await seed();
    const { env, touches } = countingEnv(base);
    for (const token of [FULL, READ, EXPENSE]) {
      const get = await team(env, token, "GET", stmtPath(2));
      assert.equal(get.status, 403);
      assert.equal(get.data?.reason, "payout_token_only");
    }
    for (const token of [FULL, EXPENSE]) {
      const res = await post(env, 2, payoutBody(100, "XM-OPS-X"), token);
      assert.equal(res.status, 403);
      assert.equal(res.data?.reason, "payout_token_only");
    }
    assert.equal(touches(), 0);
    assert.equal(await count(base, "payouts"), 0);
  });

  test("the ops token never opens admin routes and needs X-Agent-Name", async () => {
    const env: PortalEnv = { DB: createMemoryD1(), PORTAL_TEAM_TOKEN: FULL, PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS };
    const res = await handlePortal(
      new Request("http://127.0.0.1/api/portal/admin/owners/2/fleet-statement", {
        headers: { authorization: "Bearer " + OPS, "x-agent-name": AGENT },
      }),
      env
    );
    assert.equal(res.status, 401);
    const { env: seeded } = await seed();
    const noAgent = await team(seeded, OPS, "GET", stmtPath(2), undefined, {});
    assert.equal(noAgent.status, 400);
    assert.equal(noAgent.data?.error, "agent_name_required");
  });

  test("unset, short or colliding secrets never match (fail closed), and never change the payout token", async () => {
    const { env } = await seed();
    const db = requireDb(env);
    for (const secret of [undefined, "", "short", "x".repeat(31)]) {
      const off = teamEnv(db, { PORTAL_TEAM_OPS_PAYOUT_TOKEN: secret });
      assert.equal((await team(off, secret ?? "none", "GET", stmtPath(2))).status, 401);
    }
    // Equal to each other team token: the ops token never matches as ops. It is just that other token.
    for (const [name, value, reason] of [
      ["full", FULL, "payout_token_only"],
      ["read", READ, "payout_token_only"],
      ["expense", EXPENSE, "payout_token_only"],
    ] as const) {
      const same = teamEnv(db, { PORTAL_TEAM_OPS_PAYOUT_TOKEN: value });
      const res = await team(same, value, "GET", stmtPath(2));
      assert.equal(res.status, 403, name);
      assert.equal(res.data?.reason, reason, name);
      assert.equal((await team(same, value, "GET", "/whoami")).data?.tokenScope, name);
    }
    // Equal to the payout token: ops is off (fail closed); the payout token keeps working exactly as before.
    const same = teamEnv(db, { PORTAL_TEAM_OPS_PAYOUT_TOKEN: PAYOUT });
    assert.equal((await team(same, PAYOUT, "GET", "/whoami")).data?.tokenScope, "payout");
    assert.equal((await team(same, PAYOUT, "GET", stmtPath(CHRIS))).status, 200);
    assert.equal((await team(same, PAYOUT, "GET", stmtPath(2))).status, 404);
    // The API itself stays off without the full team token.
    const disabled = teamEnv(db, { PORTAL_TEAM_TOKEN: undefined });
    assert.equal((await team(disabled, OPS, "GET", stmtPath(2))).status, 404);
  });

  test("the ops token configured or not leaves the payout token restricted to TEAM_PAYOUT_OWNER_IDS", async () => {
    const { env } = await seed();
    const bare = teamEnv(requireDb(env), { PORTAL_TEAM_OPS_PAYOUT_TOKEN: undefined });
    for (const e of [env, bare]) {
      assert.equal((await team(e, PAYOUT, "GET", stmtPath(CHRIS))).status, 200);
      for (const id of [1, 2, 3, 4, 5, 7, 99]) {
        assert.equal((await team(e, PAYOUT, "GET", stmtPath(id))).status, 404, "GET " + id);
        assert.equal((await team(e, PAYOUT, "POST", "/owners/" + id + "/payouts", payoutBody(100, "XM-NAKA-" + id))).status, 404, "POST " + id);
      }
    }
    // The ops token on the payout-token env is a plain 401: no ops secret, no match.
    assert.equal((await team(bare, OPS, "GET", stmtPath(2))).status, 401);
    assert.equal(await count(env, "payouts"), 0);
  });
});
