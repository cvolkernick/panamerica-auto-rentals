import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { countPendingApprovalLines, parseProposal, summaryHash } from "../../lib/portal/team-expense-batches";
import { resetTeamRateLimit, TEAM_SCOPES } from "../../lib/portal/team";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const AGENT = "Helm test";

function teamEnv(extra: Partial<PortalEnv> = {}): PortalEnv {
  return devEnv(PANAMERICA, {
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    ...extra,
  });
}

async function team(env: PortalEnv, token: string | null, method: string, path: string, body?: unknown) {
  const headers = new Headers({ "x-agent-name": AGENT });
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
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

async function count(env: PortalEnv, table: string): Promise<number> {
  const row = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

let vinCounter = 0;

async function seedCar(env: PortalEnv, plate: string, model = "Corolla"): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1,
    year: 2022,
    make: "Toyota",
    model,
    color: "Silver",
    licensePlate: plate,
    vin: `1BATCH${String(++vinCounter).padStart(11, "0")}`,
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

type Batch = {
  id: number;
  version: number;
  status: string;
  summaryHash: string;
  summary: string[];
  entries: { carId: number; entryDate: string; category: string; amountCents: number; note: string | null }[];
};

async function propose(env: PortalEnv, entries: unknown[]) {
  const result = await team(env, EXPENSE, "POST", "/expense-batches", { entries });
  return { ...result, batch: result.data?.batch as Batch };
}

const adminPath = "/api/portal/admin/team-expense-batches";

async function approve(env: PortalEnv, batch: Batch) {
  return call(env, "POST", `${adminPath}/${batch.id}/approve`, { summaryHash: batch.summaryHash });
}

function commitBody(batch: Batch) {
  return { summaryHash: batch.summaryHash };
}

beforeEach(() => resetTeamRateLimit());

describe("expense token scope", () => {
  test("the read token is still read-only: propose, commit and direct writes are 403 read_only_token", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-R1");
    const entry = { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: "Roamly" };
    for (const [method, path, body] of [
      ["POST", "/expense-batches", { entries: [entry] }],
      ["POST", "/expense-batches/1/commit", { summaryHash: "a".repeat(64) }],
      ["POST", `/cars/${carId}/expenses`, entry],
    ] as const) {
      const denied = await team(env, READ, method, path, body);
      assert.equal(denied.status, 403, path);
      assert.equal(denied.data?.error, "read_only_token");
    }
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "expense_requests"), 0);
  });

  test("whoami reports the expense scope; GETs work; the token never opens admin routes", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-W1");
    const who = await team(env, EXPENSE, "GET", "/whoami");
    assert.equal(who.status, 200);
    assert.equal(who.data?.tokenScope, "expense");
    assert.equal(who.data?.scope, TEAM_SCOPES.expense);
    assert.equal((await team(env, EXPENSE, "GET", "/cars")).status, 200);
    assert.equal((await team(env, EXPENSE, "GET", `/cars/${carId}/expenses`)).status, 200);
    const signedOut: PortalEnv = { DB: env.DB, PORTAL_TEAM_TOKEN: FULL, PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE };
    const viaToken = await handlePortal(
      new Request(`http://127.0.0.1${adminPath}`, {
        headers: { authorization: `Bearer ${EXPENSE}`, "x-agent-name": AGENT },
      }),
      signedOut
    );
    assert.equal(viaToken.status, 401);
  });

  test("a direct expense POST is refused with approval_required and writes nothing", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-D1");
    const denied = await team(env, EXPENSE, "POST", `/cars/${carId}/expenses`, {
      entryDate: "2026-11-30",
      category: "insurance",
      amountCents: 1000,
      note: "Roamly",
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.data?.reason, "approval_required");
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "team_write_log"), 0);
  });

  test("edit and delete are blocked before any D1 access, even for a committed expense", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-E1");
    const entry = { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: "Roamly" };
    const proposed = await propose(env, [entry]);
    assert.equal((await approve(env, proposed.batch)).status, 200);
    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, commitBody(proposed.batch));
    assert.equal(committed.status, 201, committed.text);
    const expenseId = (committed.data?.expenses as { id: number }[])[0].id;

    const counted = countingEnv(env);
    const before = await count(env, "team_write_log");
    const blocked: [string, string, unknown?][] = [
      ["PATCH", `/cars/${carId}/expenses/${expenseId}`, { amountCents: 1 }],
      ["DELETE", `/cars/${carId}/expenses/${expenseId}`],
      ["PUT", `/cars/${carId}/expenses/${expenseId}`, { amountCents: 1 }],
      ["PATCH", `/cars/${carId}`, { color: "Red" }],
      ["POST", `/cars/${carId}/income`, { startDate: "2026-11-01", endDate: "2026-11-02", payoutCents: 1000 }],
      ["PATCH", `/cars/${carId}/income/1`, { payoutCents: 1 }],
      ["DELETE", `/cars/${carId}/income/1`],
      ["POST", `/expense-batches/${proposed.batch.id}/approve`, {}],
    ];
    for (const [method, path, body] of blocked) {
      const result = await team(counted.env, EXPENSE, method, path, body);
      assert.equal(result.status, 403, `${method} ${path}`);
      assert.equal(result.data?.reason, "expense_token_scope");
    }
    assert.equal(counted.touches(), 0, "blocked writes must not reach D1");
    assert.equal(await count(env, "team_write_log"), before);
    const row = await requireDb(env)
      .prepare(`SELECT amount_cents FROM expenses WHERE id = ?`)
      .bind(expenseId)
      .first<{ amount_cents: number }>();
    assert.equal(row?.amount_cents, 1000);
  });

  test("the full token cannot propose or commit, and an expense token equal to another token never matches", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-F1");
    const entry = { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null };
    const full = await team(env, FULL, "POST", "/expense-batches", { entries: [entry] });
    assert.equal(full.status, 403);
    assert.equal(full.data?.reason, "expense_token_only");
    const same = teamEnv({ PORTAL_TEAM_EXPENSE_TOKEN: FULL });
    const asFull = await team(same, FULL, "GET", "/whoami");
    assert.equal(asFull.data?.tokenScope, "full");
    const short = teamEnv({ PORTAL_TEAM_EXPENSE_TOKEN: "short" });
    assert.equal((await team(short, "short", "GET", "/whoami")).status, 401);
    const unset = teamEnv({ PORTAL_TEAM_EXPENSE_TOKEN: undefined });
    assert.equal((await team(unset, EXPENSE, "GET", "/whoami")).status, 401);
  });
});

describe("propose", () => {
  test("stores a pending batch, writes no expense, and returns the exact summary and hash", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-P1");
    const result = await propose(env, [
      { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 17482, note: "Roamly" },
    ]);
    assert.equal(result.status, 201, result.text);
    assert.equal(result.batch.status, "pending");
    assert.match(result.batch.summaryHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(result.batch.summary, ["1. 2022 Toyota Corolla BATCH-P1 | 2026-11-30 | insurance | $174.82 | Roamly"]);
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "team_write_log"), 0);
    const expected = await summaryHash(parseProposal({ entries: [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 17482, note: "Roamly" }] }).ok
      ? [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 17482, note: "Roamly" }]
      : []);
    assert.equal(result.batch.summaryHash, expected);
    const stored = await requireDb(env).prepare(
      `SELECT source, submitted_by_label, agent_name, status FROM expense_requests`
    ).first<{
      source: string;
      submitted_by_label: string;
      agent_name: string;
      status: string;
    }>();
    assert.deepEqual(
      { ...stored },
      { source: "agent", submitted_by_label: "helm-team-token", agent_name: AGENT, status: "pending" }
    );
    assert.equal((result.data?.batch as { source: string }).source, "helm-team-token");
  });

  test("uses the admin expense validation: category list, amount > 0, note <= 200, ledger start, car exists, no PII", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-V1");
    const ok = { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 100, note: "x" };
    const bad: [string, unknown][] = [
      ["commission category", { ...ok, category: "commission" }],
      ["unknown category", { ...ok, category: "yacht" }],
      ["zero amount", { ...ok, amountCents: 0 }],
      ["negative amount", { ...ok, amountCents: -5 }],
      ["fractional amount", { ...ok, amountCents: 1.5 }],
      ["over cap", { ...ok, amountCents: 5_000_001 }],
      ["note too long", { ...ok, note: "n".repeat(201) }],
      ["note with email", { ...ok, note: "mail a@b.co" }],
      ["note with phone", { ...ok, note: "call 305-555-0100" }],
      ["before ledger start", { ...ok, entryDate: "2026-10-31" }],
      ["bad date", { ...ok, entryDate: "2026-02-31" }],
      ["unknown car", { ...ok, carId: 9999 }],
      ["missing car id", { ...ok, carId: undefined }],
      ["extra key", { ...ok, createdBy: 1 }],
    ];
    for (const [label, entry] of bad) {
      const result = await propose(env, [entry]);
      assert.equal(result.status, 400, label);
    }
    assert.equal((await team(env, EXPENSE, "POST", "/expense-batches", { entries: [] })).status, 400);
    assert.equal((await team(env, EXPENSE, "POST", "/expense-batches", { entries: Array(21).fill(ok) })).status, 400);
    assert.equal((await team(env, EXPENSE, "POST", "/expense-batches", { entries: [ok], approved: true })).status, 400);
    assert.equal(await count(env, "expense_requests"), 0);
    assert.equal((await propose(env, [ok])).status, 201);
  });
});

describe("approval and commit", () => {
  test("commit without approval fails and writes nothing", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-C1");
    const proposed = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null }]);
    const result = await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, commitBody(proposed.batch));
    assert.equal(result.status, 403);
    assert.equal(result.data?.reason, "approval_required");
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "team_write_log"), 0);
    // Unknown batch, missing hash.
    assert.equal((await team(env, EXPENSE, "POST", "/expense-batches/999/commit", commitBody(proposed.batch))).status, 404);
    assert.equal((await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, {})).status, 400);
  });

  test("approval needs an admin session: a signed-out caller, the team token and a non-admin cannot approve", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-A1");
    const proposed = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null }]);
    const path = `${adminPath}/${proposed.batch.id}/approve`;
    const signedOut: PortalEnv = { DB: env.DB, PORTAL_TEAM_TOKEN: FULL, PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE };
    assert.equal((await call(signedOut, "POST", path, commitBody(proposed.batch))).status, 401);
    const viaToken = await handlePortal(
      new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${EXPENSE}`, "x-agent-name": AGENT, "content-type": "application/json" },
        body: JSON.stringify(commitBody(proposed.batch)),
      }),
      signedOut
    );
    assert.equal(viaToken.status, 401);
    const owner = await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: "dealer.partner@example.com" });
    assert.equal(owner.status, 201);
    const nonAdmin = await call({ ...env, PORTAL_DEV_EMAIL: "dealer.partner@example.com" }, "POST", path, commitBody(proposed.batch));
    assert.equal(nonAdmin.status, 403);
    const still = await team(env, EXPENSE, "GET", `/expense-batches/${proposed.batch.id}`);
    assert.equal((still.data?.batch as Batch).status, "pending");
  });

  test("approval must carry the batch hash; a wrong hash is refused and the batch stays pending", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-H1");
    const proposed = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null }]);
    const path = `${adminPath}/${proposed.batch.id}/approve`;
    assert.equal((await call(env, "POST", path, {})).status, 400);
    assert.equal((await call(env, "POST", path, { summaryHash: "0".repeat(64) })).status, 409);
    assert.equal((await team(env, EXPENSE, "GET", `/expense-batches/${proposed.batch.id}`)).data?.batch !== undefined, true);
    const commit = await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, commitBody(proposed.batch));
    assert.equal(commit.status, 403);
  });

  test("an approved commit writes exactly the approved entries, logged with source and batch id", async () => {
    const env = teamEnv();
    const corolla24 = await seedCar(env, "24EWUH");
    const model3 = await seedCar(env, "26EWUH", "Model 3");
    const corolla25 = await seedCar(env, "25EWUH");
    const soul = await seedCar(env, "SQRL59", "Soul");
    const entries = [
      { carId: corolla24, entryDate: "2026-11-30", category: "insurance", amountCents: 17482, note: "Roamly" },
      { carId: model3, entryDate: "2026-11-30", category: "insurance", amountCents: 16572, note: "Roamly" },
      { carId: corolla25, entryDate: "2026-11-30", category: "insurance", amountCents: 16664, note: "Roamly" },
      { carId: soul, entryDate: "2026-11-30", category: "insurance", amountCents: 7474, note: "Roamly" },
    ];
    const proposed = await propose(env, entries);
    assert.equal(proposed.status, 201, proposed.text);
    assert.equal((proposed.data?.batch as { totalCents: number }).totalCents, 58192);

    const listed = await call(env, "GET", adminPath);
    assert.equal(listed.status, 200);
    assert.equal((listed.data?.batches as Batch[]).length, 1);

    const approved = await approve(env, proposed.batch);
    assert.equal(approved.status, 200, approved.text);
    assert.equal((approved.data?.batch as Batch).status, "approved");
    assert.equal(await count(env, "expenses"), 0, "approval alone writes nothing");

    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, commitBody(proposed.batch));
    assert.equal(committed.status, 201, committed.text);
    assert.equal((committed.data?.batch as Batch).status, "committed");

    const rows = await requireDb(env)
      .prepare(`SELECT car_id, entry_date, category, amount_cents, note FROM expenses ORDER BY id`)
      .bind()
      .all<{ car_id: number; entry_date: string; category: string; amount_cents: number; note: string }>();
    assert.deepEqual(
      rows.results.map((row) => ({
        carId: row.car_id,
        entryDate: row.entry_date,
        category: row.category,
        amountCents: row.amount_cents,
        note: row.note,
      })),
      entries
    );
    const logs = await requireDb(env)
      .prepare(`SELECT agent_name, action, car_id, entity_id, after_json FROM team_write_log ORDER BY id`)
      .bind()
      .all<{ agent_name: string; action: string; car_id: number; entity_id: number; after_json: string }>();
    assert.equal(logs.results.length, 4);
    logs.results.forEach((log, index) => {
      assert.equal(log.agent_name, AGENT);
      assert.equal(log.action, "expense.create");
      assert.equal(log.car_id, entries[index].carId);
      const after = JSON.parse(log.after_json) as Record<string, unknown>;
      assert.equal(after.source, "helm-team-token");
      assert.equal(after.batchId, proposed.batch.id);
      assert.equal(after.amountCents, entries[index].amountCents);
    });
    const ids = (committed.data?.expenses as { id: number }[]).map((expense) => expense.id);
    assert.deepEqual(ids, logs.results.map((log) => log.entity_id));
  });

  test("replay and double commit are blocked: a second and a parallel commit write nothing more", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-X1");
    const proposed = await propose(env, [
      { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: "one" },
      { carId, entryDate: "2026-11-30", category: "fuel", amountCents: 2000, note: "two" },
    ]);
    assert.equal((await approve(env, proposed.batch)).status, 200);
    const path = `/expense-batches/${proposed.batch.id}/commit`;
    const results = await Promise.all([
      team(env, EXPENSE, "POST", path, commitBody(proposed.batch)),
      team(env, EXPENSE, "POST", path, commitBody(proposed.batch)),
    ]);
    const statuses = results.map((result) => result.status).sort();
    assert.deepEqual(statuses, [201, 409]);
    assert.equal(await count(env, "expenses"), 2);
    assert.equal(await count(env, "team_write_log"), 2);
    const again = await team(env, EXPENSE, "POST", path, commitBody(proposed.batch));
    assert.equal(again.status, 409);
    assert.equal(again.data?.reason, "already_committed");
    assert.equal(await count(env, "expenses"), 2);
    assert.equal((await approve(env, proposed.batch)).status, 409, "a committed batch cannot be approved again");
  });

  test("a rejected or expired batch cannot be committed, and an expired one cannot be approved", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-Y1");
    const entry = { carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null };

    const rejected = await propose(env, [entry]);
    const reject = await call(env, "POST", `${adminPath}/${rejected.batch.id}/reject`, {});
    assert.equal(reject.status, 200);
    const afterReject = await team(env, EXPENSE, "POST", `/expense-batches/${rejected.batch.id}/commit`, commitBody(rejected.batch));
    assert.equal(afterReject.status, 409);
    assert.equal(afterReject.data?.reason, "batch_rejected");

    const expired = await propose(env, [entry]);
    await requireDb(env)
      .prepare(`UPDATE expense_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
      .bind(expired.batch.id)
      .run();
    assert.equal((await approve(env, expired.batch)).status, 410);
    const afterExpire = await team(env, EXPENSE, "POST", `/expense-batches/${expired.batch.id}/commit`, commitBody(expired.batch));
    assert.equal(afterExpire.status, 410);

    const lapsed = await propose(env, [entry]);
    assert.equal((await approve(env, lapsed.batch)).status, 200);
    await requireDb(env)
      .prepare(`UPDATE expense_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
      .bind(lapsed.batch.id)
      .run();
    assert.equal((await team(env, EXPENSE, "POST", `/expense-batches/${lapsed.batch.id}/commit`, commitBody(lapsed.batch))).status, 410);
    assert.equal(await count(env, "expenses"), 0);
  });

  test("entries changed in D1 after approval no longer match the approved hash and are not written", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-T1");
    const proposed = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null }]);
    assert.equal((await approve(env, proposed.batch)).status, 200);
    await requireDb(env)
      .prepare(`UPDATE expense_request_entries SET amount_cents = 999999 WHERE request_id = ?`)
      .bind(proposed.batch.id)
      .run();
    const result = await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, commitBody(proposed.batch));
    assert.equal(result.status, 409);
    assert.equal(result.data?.reason, "hash_mismatch");
    assert.equal(await count(env, "expenses"), 0);
  });

  test("a commit that fails the ledger-start rule at commit time is refused and stays approved", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-L1");
    const proposed = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null }]);
    assert.equal((await approve(env, proposed.batch)).status, 200);
    await requireDb(env).prepare(`UPDATE cars SET ledger_start_date = '2026-12-01' WHERE id = ?`).bind(carId).run();
    const result = await team(env, EXPENSE, "POST", `/expense-batches/${proposed.batch.id}/commit`, commitBody(proposed.batch));
    assert.equal(result.status, 400);
    assert.equal(await count(env, "expenses"), 0);
    const row = await requireDb(env).prepare(`SELECT status FROM expense_requests WHERE id = ?`).bind(proposed.batch.id).first<{ status: string }>();
    assert.equal(row?.status, "approved");
  });

  test("before migration 0016 is applied the batch routes answer migration_pending", async () => {
    const env = teamEnv();
    await requireDb(env).prepare(`DROP TABLE expense_request_entries`).bind().run();
    await requireDb(env).prepare(`DROP TABLE expense_requests`).bind().run();
    const carId = await seedCar(env, "BATCH-M1");
    const proposed = await team(env, EXPENSE, "POST", "/expense-batches", {
      entries: [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: null }],
    });
    assert.equal(proposed.status, 409);
    assert.equal(proposed.data?.reason, "migration_pending");
    assert.equal((await call(env, "GET", adminPath)).status, 409);
  });
});

describe("spec and approval page", () => {
  test("the docs state the approval-card requirement and the portal approval limit", () => {
    const docs = readFileSync("docs/team-connector.md", "utf8");
    assert.match(docs, /approval card that lists the exact entries \(car, date, category, amount, note\)/);
    assert.match(docs, /No card and no approval means no write/);
    assert.match(docs, /Chris's tap has to happen on the portal approval page/);
    assert.match(docs, /PORTAL_TEAM_EXPENSE_TOKEN/);
    assert.match(docs, /0016_expense_requests\.sql/);
  });

  test("the approval page holds no token and only talks to the admin-session API", () => {
    const page = readFileSync("app/admin/expense-approvals/expense-approvals.tsx", "utf8");
    assert.match(page, /\/api\/portal\/admin\/team-expense-batches/);
    assert.doesNotMatch(page, /PORTAL_TEAM|PANAM_TEAM|Bearer|Authorization|\/api\/portal\/team\//);
    assert.match(page, /isAdmin/);
  });

  test("migration 0016 only creates the two batch tables", () => {
    const sql = readFileSync("migrations/0016_expense_requests.sql", "utf8");
    const statements = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    assert.deepEqual([...statements.matchAll(/^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\s+(\w+(?:\s+INDEX)?)\s*(\w+)?/gim)].map((m) => `${m[1]} ${m[2]} ${m[3] ?? ""}`.trim().toUpperCase()), [
      "CREATE TABLE EXPENSE_REQUESTS",
      "CREATE INDEX IDX_EXPENSE_REQUESTS_SOURCE_STATUS",
      "CREATE TABLE EXPENSE_REQUEST_ENTRIES",
      "CREATE INDEX IDX_EXPENSE_REQUEST_ENTRIES_REQUEST",
    ]);
  });
});

describe("generalized schema", () => {
  const hash = "a".repeat(64);

  async function insertManagerRequest(env: PortalEnv, accountId: number, carId: number): Promise<number> {
    const db = requireDb(env);
    const inserted = await db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
         VALUES ('manager', ?, 'pending', 1, 1000, ?)`
      )
      .bind(accountId, hash)
      .run();
    const id = Number(inserted.meta.last_row_id);
    await db
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing)
         VALUES (?, 1, ?, '2026-11-30', 'insurance', 1000, 'manager-only', 'owner')`
      )
      .bind(id, carId)
      .run();
    return id;
  }

  test("CHECK constraints reject invalid source, billing, agent shape, and manager shape", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-CK");
    const db = requireDb(env);
    const goodAgent = {
      source: "agent",
      submitted_by_label: "helm-team-token",
      agent_name: "Helm",
      expires_at: "2026-12-06T00:00:00.000Z",
      entry_count: 1,
      total_cents: 1000,
      summary_hash: hash,
      submitted_by_account_id: null as number | null,
    };
    async function insertRequest(extra: Record<string, unknown>) {
      const row = { ...goodAgent, ...extra };
      return db
        .prepare(
          `INSERT INTO expense_requests (source, submitted_by_label, agent_name, submitted_by_account_id, status, entry_count, total_cents, summary_hash, expires_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
        )
        .bind(
          row.source,
          row.submitted_by_label ?? null,
          row.agent_name ?? null,
          row.submitted_by_account_id ?? null,
          row.entry_count,
          row.total_cents,
          row.summary_hash,
          row.expires_at ?? null
        )
        .run();
    }
    await assert.rejects(() => insertRequest({ source: "admin" }));
    await assert.rejects(() => insertRequest({ expires_at: null }));
    await assert.rejects(() => insertRequest({ agent_name: null }));
    await assert.rejects(() => insertRequest({ submitted_by_label: null }));
    await assert.rejects(() =>
      insertRequest({ source: "manager", submitted_by_label: null, agent_name: null, expires_at: null, submitted_by_account_id: null })
    );
    const ok = await insertRequest({});
    const requestId = Number(ok.meta.last_row_id);
    await assert.rejects(() =>
      db
        .prepare(
          `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, billing)
           VALUES (?, 1, ?, '2026-11-30', 'insurance', 1000, 'owner-plus')`
        )
        .bind(requestId, carId)
        .run()
    );
    await db
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, billing)
         VALUES (?, 1, ?, '2026-11-30', 'insurance', 1000, 'owner')`
      )
      .bind(requestId, carId)
      .run();
  });

  test("a manager-source row is not listed or approvable through the agent flow", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-MGR");
    const owner = await call(env, "POST", "/api/portal/admin/owners", { name: "Example Manager", email: "example.manager@example.com" });
    assert.equal(owner.status, 201, owner.text);
    const accountId = (owner.data?.owner as { id: number }).id;
    const managerId = await insertManagerRequest(env, accountId, carId);

    const agent = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 17482, note: "Roamly" }]);
    assert.equal(agent.status, 201, agent.text);

    const listed = await call(env, "GET", adminPath);
    assert.equal(listed.status, 200);
    const batches = listed.data?.batches as { id: number; source: string }[];
    assert.deepEqual(batches.map((batch) => batch.id), [agent.batch.id]);
    assert.equal(batches[0].source, "helm-team-token");

    const teamList = await team(env, EXPENSE, "GET", "/expense-batches");
    assert.equal(teamList.status, 200);
    assert.deepEqual(((teamList.data?.batches as { id: number }[]) ?? []).map((batch) => batch.id), [agent.batch.id]);

    const hidden = await team(env, EXPENSE, "GET", `/expense-batches/${managerId}`);
    assert.equal(hidden.status, 404);
    assert.equal(hidden.data?.error, "batch_not_found");

    const adminGet = await call(env, "GET", `${adminPath}/${managerId}`);
    assert.equal(adminGet.status, 404);

    const approved = await call(env, "POST", `${adminPath}/${managerId}/approve`, { summaryHash: hash });
    assert.equal(approved.status, 404);

    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${managerId}/commit`, { summaryHash: hash });
    assert.equal(committed.status, 404);

    const row = await requireDb(env)
      .prepare(`SELECT status, source FROM expense_requests WHERE id = ?`)
      .bind(managerId)
      .first<{ status: string; source: string }>();
    assert.deepEqual({ ...row }, { status: "pending", source: "manager" });
    assert.equal(await count(env, "expenses"), 0);
  });

  test("agent entries are stored with billing owner and no file key", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-BL");
    const proposed = await propose(env, [{ carId, entryDate: "2026-11-30", category: "insurance", amountCents: 1000, note: "Roamly" }]);
    assert.equal(proposed.status, 201);
    const entry = await requireDb(env)
      .prepare(`SELECT billing, file_key FROM expense_request_entries WHERE request_id = ?`)
      .bind(proposed.batch.id)
      .first<{ billing: string; file_key: string | null }>();
    assert.equal(entry?.billing, "owner");
    assert.equal(entry?.file_key, null);
  });
});

// ---- per-line decisions (migration 0017) ------------------------------------------------------------

type LineBatch = Omit<Batch, "entries"> & {
  pendingLines: number;
  approvedLines: number;
  declinedLines: number;
  approvedTotalCents: number;
  entries: (Batch["entries"][number] & { position: number; decision: string; expenseId: number | null })[];
};

const ROAMLY = [
  { plate: "24EWUH", model: "Corolla", amountCents: 17482 },
  { plate: "26EWUH", model: "Model 3", amountCents: 16572 },
  { plate: "25EWUH", model: "Corolla", amountCents: 16664 },
  { plate: "SQRL59", model: "Soul", amountCents: 7474 },
];

async function proposeRoamly(env: PortalEnv): Promise<{ batch: LineBatch; carIds: number[] }> {
  const carIds: number[] = [];
  for (const car of ROAMLY) carIds.push(await seedCar(env, car.plate, car.model));
  const proposed = await propose(
    env,
    ROAMLY.map((car, index) => ({
      carId: carIds[index],
      entryDate: "2026-11-30",
      category: "insurance",
      amountCents: car.amountCents,
      note: "Roamly",
    }))
  );
  assert.equal(proposed.status, 201, proposed.text);
  return { batch: proposed.batch as LineBatch, carIds };
}

function decisionsBody(batch: { summaryHash: string; version: number }, decisions: [number, string][]) {
  return {
    summaryHash: batch.summaryHash,
    version: batch.version,
    decisions: decisions.map(([position, decision]) => ({ position, decision })),
  };
}

async function decideLines(env: PortalEnv, batch: { id: number; summaryHash: string; version: number }, decisions: [number, string][]) {
  return call(env, "POST", `${adminPath}/${batch.id}/decisions`, decisionsBody(batch, decisions));
}

async function currentBatch(env: PortalEnv, id: number): Promise<LineBatch> {
  const result = await call(env, "GET", `${adminPath}/${id}`);
  assert.equal(result.status, 200, result.text);
  return result.data?.batch as LineBatch;
}

describe("per-line decisions", () => {
  test("a proposed batch starts with every line pending and reports per-line status and a version", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    assert.equal(batch.status, "pending");
    assert.equal(batch.version, 1);
    assert.equal(batch.pendingLines, 4);
    assert.equal(batch.approvedLines, 0);
    assert.equal(batch.declinedLines, 0);
    assert.deepEqual(batch.entries.map((entry) => entry.decision), ["pending", "pending", "pending", "pending"]);
    const viaTeam = await team(env, EXPENSE, "GET", `/expense-batches/${batch.id}`);
    assert.deepEqual(
      ((viaTeam.data?.batch as LineBatch).entries).map((entry) => [entry.position, entry.decision]),
      [[1, "pending"], [2, "pending"], [3, "pending"], [4, "pending"]]
    );
  });

  test("one line at a time: the batch stays pending, bumps the version, and cannot be committed until every line is decided", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const first = await decideLines(env, batch, [[1, "approved"]]);
    assert.equal(first.status, 200, first.text);
    const afterFirst = first.data?.batch as LineBatch;
    assert.equal(afterFirst.status, "pending");
    assert.equal(afterFirst.version, 2);
    assert.equal(afterFirst.pendingLines, 3);
    assert.equal(afterFirst.approvedLines, 1);
    assert.equal(afterFirst.entries[0].decision, "approved");

    const second = await decideLines(env, afterFirst, [[2, "declined"]]);
    assert.equal(second.status, 200, second.text);
    const afterSecond = second.data?.batch as LineBatch;
    assert.equal(afterSecond.status, "pending");
    assert.equal(afterSecond.version, 3);
    assert.deepEqual(afterSecond.entries.map((entry) => entry.decision), ["approved", "declined", "pending", "pending"]);

    // Commit is refused while any line is pending, and writes nothing.
    const refused = await team(env, EXPENSE, "POST", `/expense-batches/${batch.id}/commit`, commitBody(batch));
    assert.equal(refused.status, 403);
    assert.equal(refused.data?.reason, "approval_required");
    assert.equal(refused.data?.pendingLines, 2);
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "team_write_log"), 0);
    // The summary hash never changes with decisions.
    assert.equal(afterSecond.summaryHash, batch.summaryHash);
  });

  test("mixed decisions: approve 3, decline 1 -> batch approved, commit writes only the 3 approved lines", async () => {
    const env = teamEnv();
    const { batch, carIds } = await proposeRoamly(env);
    const decided = await decideLines(env, batch, [[1, "approved"], [2, "approved"], [3, "approved"], [4, "declined"]]);
    assert.equal(decided.status, 200, decided.text);
    const approved = decided.data?.batch as LineBatch;
    assert.equal(approved.status, "approved");
    assert.equal(approved.pendingLines, 0);
    assert.equal(approved.approvedLines, 3);
    assert.equal(approved.declinedLines, 1);
    assert.equal(approved.approvedTotalCents, 17482 + 16572 + 16664);
    assert.equal(await count(env, "expenses"), 0, "deciding writes nothing");

    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${batch.id}/commit`, commitBody(batch));
    assert.equal(committed.status, 201, committed.text);
    const done = committed.data?.batch as LineBatch;
    assert.equal(done.status, "committed");
    assert.deepEqual(done.entries.map((entry) => [entry.decision, entry.expenseId !== null]), [
      ["approved", true],
      ["approved", true],
      ["approved", true],
      ["declined", false],
    ]);
    const expenses = committed.data?.expenses as { id: number; amountCents: number }[];
    assert.deepEqual(expenses.map((expense) => expense.amountCents), [17482, 16572, 16664]);

    const rows = await requireDb(env)
      .prepare(`SELECT car_id, amount_cents FROM expenses ORDER BY id`)
      .bind()
      .all<{ car_id: number; amount_cents: number }>();
    assert.deepEqual(rows.results.map((row) => [row.car_id, row.amount_cents]), [
      [carIds[0], 17482],
      [carIds[1], 16572],
      [carIds[2], 16664],
    ]);
    const logs = await requireDb(env)
      .prepare(`SELECT car_id, entity_id, after_json FROM team_write_log ORDER BY id`)
      .bind()
      .all<{ car_id: number; entity_id: number; after_json: string }>();
    assert.equal(logs.results.length, 3, "one write_log row per written line, none for the declined line");
    assert.deepEqual(logs.results.map((log) => (JSON.parse(log.after_json) as { batchPosition: number }).batchPosition), [1, 2, 3]);
    assert.deepEqual(logs.results.map((log) => log.entity_id), expenses.map((expense) => expense.id));
    assert.ok(!logs.results.some((log) => log.car_id === carIds[3]), "no row for the declined Soul line");

    // Replay (sequential and parallel) is a 409 and writes nothing more.
    const again = await team(env, EXPENSE, "POST", `/expense-batches/${batch.id}/commit`, commitBody(batch));
    assert.equal(again.status, 409);
    assert.equal(again.data?.reason, "already_committed");
    assert.equal(await count(env, "expenses"), 3);
    assert.equal(await count(env, "team_write_log"), 3);
  });

  test("a non-contiguous approval writes the right lines with the right batchPosition, and parallel commits write once", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const decided = await decideLines(env, batch, [[1, "declined"], [2, "approved"], [3, "declined"], [4, "approved"]]);
    assert.equal(decided.status, 200, decided.text);
    const path = `/expense-batches/${batch.id}/commit`;
    const results = await Promise.all([
      team(env, EXPENSE, "POST", path, commitBody(batch)),
      team(env, EXPENSE, "POST", path, commitBody(batch)),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    assert.equal(await count(env, "expenses"), 2);
    const logs = await requireDb(env).prepare(`SELECT after_json FROM team_write_log ORDER BY id`).bind().all<{ after_json: string }>();
    assert.deepEqual(
      logs.results.map((log) => {
        const after = JSON.parse(log.after_json) as { batchPosition: number; amountCents: number };
        return [after.batchPosition, after.amountCents];
      }),
      [[2, 16572], [4, 7474]]
    );
    const wrongHash = await team(env, EXPENSE, "POST", path, { summaryHash: "0".repeat(64) });
    assert.equal(wrongHash.status, 409);
  });

  test("all lines declined -> batch rejected, nothing written, commit refused", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const decided = await decideLines(env, batch, [[1, "declined"], [2, "declined"], [3, "declined"], [4, "declined"]]);
    assert.equal(decided.status, 200, decided.text);
    const rejected = decided.data?.batch as LineBatch;
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.declinedLines, 4);
    const commit = await team(env, EXPENSE, "POST", `/expense-batches/${batch.id}/commit`, commitBody(batch));
    assert.equal(commit.status, 409);
    assert.equal(commit.data?.reason, "batch_rejected");
    assert.equal(await count(env, "expenses"), 0);
    assert.equal(await count(env, "team_write_log"), 0);
  });

  test("declining the last pending line of a partly approved batch approves the batch; declining the last of a declined one rejects it", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const a = await decideLines(env, batch, [[1, "approved"], [2, "declined"], [3, "declined"]]);
    assert.equal((a.data?.batch as LineBatch).status, "pending");
    const b = await decideLines(env, a.data?.batch as LineBatch, [[4, "declined"]]);
    assert.equal((b.data?.batch as LineBatch).status, "approved");
    assert.equal((b.data?.batch as LineBatch).approvedLines, 1);
  });

  test("Approve all and Decline all are shortcuts over the lines still pending", async () => {
    const env = teamEnv();
    const first = await proposeRoamly(env);
    const some = await decideLines(env, first.batch, [[2, "declined"]]);
    const afterSome = some.data?.batch as LineBatch;
    const all = await call(env, "POST", `${adminPath}/${first.batch.id}/approve`, {
      summaryHash: afterSome.summaryHash,
      version: afterSome.version,
    });
    assert.equal(all.status, 200, all.text);
    const approvedAll = all.data?.batch as LineBatch;
    assert.equal(approvedAll.status, "approved");
    assert.deepEqual(approvedAll.entries.map((entry) => entry.decision), ["approved", "declined", "approved", "approved"]);
    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${first.batch.id}/commit`, commitBody(first.batch));
    assert.equal(committed.status, 201, committed.text);
    assert.equal(await count(env, "expenses"), 3);

    const second = await propose(env, [
      { carId: first.carIds[0], entryDate: "2026-11-29", category: "fuel", amountCents: 500, note: "a" },
      { carId: first.carIds[0], entryDate: "2026-11-29", category: "fuel", amountCents: 600, note: "b" },
    ]);
    const declined = await call(env, "POST", `${adminPath}/${second.batch.id}/reject`, {});
    assert.equal(declined.status, 200, declined.text);
    assert.equal((declined.data?.batch as LineBatch).status, "rejected");
    assert.equal((declined.data?.batch as LineBatch).declinedLines, 2);
  });

  test("stale data is a 409: an old version, an already decided line, and a wrong hash change nothing", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const ok = await decideLines(env, batch, [[1, "approved"]]);
    assert.equal(ok.status, 200, ok.text);

    // Same (now stale) version again, even for a different line.
    const stale = await decideLines(env, batch, [[2, "declined"]]);
    assert.equal(stale.status, 409);
    assert.equal(stale.data?.reason, "stale_version");
    assert.equal(stale.data?.version, 2);

    // Fresh version, but a line that is already decided.
    const fresh = await currentBatch(env, batch.id);
    const again = await decideLines(env, fresh, [[1, "declined"]]);
    assert.equal(again.status, 409);
    assert.equal(again.data?.reason, "line_already_decided");

    const wrongHash = await call(env, "POST", `${adminPath}/${batch.id}/decisions`, {
      ...decisionsBody(fresh, [[2, "approved"]]),
      summaryHash: "0".repeat(64),
    });
    assert.equal(wrongHash.status, 409);
    assert.equal(wrongHash.data?.reason, "hash_mismatch");

    const after = await currentBatch(env, batch.id);
    assert.deepEqual(after.entries.map((entry) => entry.decision), ["approved", "pending", "pending", "pending"]);
    assert.equal(after.version, 2);
    // The legacy shortcut checks a version too when one is sent.
    const staleAll = await call(env, "POST", `${adminPath}/${batch.id}/approve`, { summaryHash: batch.summaryHash, version: 1 });
    assert.equal(staleAll.status, 409);
    assert.equal(staleAll.data?.reason, "stale_version");
  });

  test("two parallel decisions at the same version: one wins, the other is a 409 and changes nothing", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const results = await Promise.all([
      decideLines(env, batch, [[1, "approved"], [2, "approved"]]),
      decideLines(env, batch, [[3, "declined"], [4, "declined"]]),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const after = await currentBatch(env, batch.id);
    assert.equal(after.version, 2);
    assert.equal(after.pendingLines, 2);
    assert.equal(after.entries.filter((entry) => entry.decision !== "pending").length, 2);
  });

  test("bad decision bodies are 400 and change nothing", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const path = `${adminPath}/${batch.id}/decisions`;
    const good = decisionsBody(batch, [[1, "approved"]]);
    const bad: [string, unknown][] = [
      ["no body fields", {}],
      ["no version", { summaryHash: batch.summaryHash, decisions: good.decisions }],
      ["no hash", { version: 1, decisions: good.decisions }],
      ["empty decisions", { ...good, decisions: [] }],
      ["position 0", decisionsBody(batch, [[0, "approved"]])],
      ["position past the end", decisionsBody(batch, [[5, "approved"]])],
      ["duplicate position", decisionsBody(batch, [[1, "approved"], [1, "declined"]])],
      ["pending is not a decision", decisionsBody(batch, [[1, "pending"]])],
      ["unknown decision", decisionsBody(batch, [[1, "maybe"]])],
      ["extra key", { ...good, status: "approved" }],
      ["extra decision key", { ...good, decisions: [{ position: 1, decision: "approved", billing: "internal" }] }],
    ];
    for (const [label, body] of bad) {
      const result = await call(env, "POST", path, body);
      assert.equal(result.status, 400, label);
    }
    const after = await currentBatch(env, batch.id);
    assert.equal(after.pendingLines, 4);
    assert.equal(after.version, 1);
  });

  test("an expired batch cannot be decided (410), and an approved line of an expired batch cannot be committed", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const partly = await decideLines(env, batch, [[1, "approved"]]);
    assert.equal(partly.status, 200);
    await requireDb(env)
      .prepare(`UPDATE expense_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
      .bind(batch.id)
      .run();
    const late = await decideLines(env, partly.data?.batch as LineBatch, [[2, "approved"]]);
    assert.equal(late.status, 410);
    assert.equal((await team(env, EXPENSE, "POST", `/expense-batches/${batch.id}/commit`, commitBody(batch))).status, 410);
    assert.equal(await count(env, "expenses"), 0);
  });

  test("auth is unchanged: team tokens get 401 on the decisions route, non-admins get 403, nothing changes", async () => {
    const env = teamEnv();
    const { batch } = await proposeRoamly(env);
    const path = `${adminPath}/${batch.id}/decisions`;
    const body = decisionsBody(batch, [[1, "approved"]]);
    const signedOut: PortalEnv = { DB: env.DB, PORTAL_TEAM_TOKEN: FULL, PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE };
    assert.equal((await call(signedOut, "POST", path, body)).status, 401);
    for (const token of [EXPENSE, FULL, READ]) {
      const viaToken = await handlePortal(
        new Request(`http://127.0.0.1${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "x-agent-name": AGENT, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { ...signedOut, PORTAL_TEAM_READ_TOKEN: READ }
      );
      assert.equal(viaToken.status, 401);
    }
    const owner = await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: "dealer.partner@example.com" });
    assert.equal(owner.status, 201);
    const nonAdmin = await call({ ...env, PORTAL_DEV_EMAIL: "dealer.partner@example.com" }, "POST", path, body);
    assert.equal(nonAdmin.status, 403);
    // The expense token cannot decide through the team API either.
    const viaTeam = await team(env, EXPENSE, "POST", `/expense-batches/${batch.id}/decisions`, body);
    assert.equal(viaTeam.status, 403);
    const after = await currentBatch(env, batch.id);
    assert.equal(after.pendingLines, 4);
    assert.equal(await count(env, "expenses"), 0);
  });

  test("a manager-source request is still invisible to the per-line route", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "BATCH-PL-MGR");
    const owner = await call(env, "POST", "/api/portal/admin/owners", { name: "Example Manager", email: "example.manager@example.com" });
    const accountId = (owner.data?.owner as { id: number }).id;
    const inserted = await requireDb(env)
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash)
         VALUES ('manager', ?, 'pending', 1, 1000, ?)`
      )
      .bind(accountId, "a".repeat(64))
      .run();
    const id = Number(inserted.meta.last_row_id);
    await requireDb(env)
      .prepare(
        `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing)
         VALUES (?, 1, ?, '2026-11-30', 'insurance', 1000, 'm', 'owner')`
      )
      .bind(id, carId)
      .run();
    const result = await call(env, "POST", `${adminPath}/${id}/decisions`, {
      summaryHash: "a".repeat(64),
      version: 1,
      decisions: [{ position: 1, decision: "approved" }],
    });
    assert.equal(result.status, 404);
    const row = await requireDb(env).prepare(`SELECT decision FROM expense_request_entries WHERE request_id = ?`).bind(id).first<{ decision: string }>();
    assert.equal(row?.decision, "pending");
  });
});

describe("batch proposed under the 0016 schema", () => {
  /** Inserts a batch exactly the way the 0016 code did (no decision column), on a database at 0016. */
  async function oldBatch(env: PortalEnv, carIds: number[], status: "pending" | "approved" | "rejected" = "pending") {
    const entries = carIds.map((carId, index) => ({
      carId,
      entryDate: "2026-11-30",
      category: "insurance" as const,
      amountCents: ROAMLY[index].amountCents,
      note: "Roamly",
    }));
    const hash = await summaryHash(entries);
    const db = requireDb(env);
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const inserted = await db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_label, agent_name, status, entry_count, total_cents, summary_hash, expires_at, decided_at)
         VALUES ('agent', 'helm-team-token', ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(AGENT, status, entries.length, entries.reduce((sum, entry) => sum + entry.amountCents, 0), hash, expires, status === "pending" ? null : "2026-12-05T20:00:00.000Z")
      .run();
    const id = Number(inserted.meta.last_row_id);
    for (const [index, entry] of entries.entries()) {
      await db
        .prepare(
          `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'owner')`
        )
        .bind(id, index + 1, entry.carId, entry.entryDate, entry.category, entry.amountCents, entry.note)
        .run();
    }
    return { id, hash };
  }

  async function oldEnv() {
    const db = createMemoryD1({ through: "0016" });
    const env = teamEnv({ DB: db });
    const carIds: number[] = [];
    for (const car of ROAMLY) carIds.push(await seedCar(env, car.plate, car.model));
    return { db, env, carIds };
  }

  test("before 0017 the new code answers migration_pending and writes nothing", async () => {
    const { env, carIds } = await oldEnv();
    const old = await oldBatch(env, carIds);
    assert.equal((await call(env, "GET", adminPath)).status, 409);
    const refused = await team(env, EXPENSE, "GET", `/expense-batches/${old.id}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.data?.reason, "migration_pending");
    const commit = await team(env, EXPENSE, "POST", `/expense-batches/${old.id}/commit`, { summaryHash: old.hash });
    assert.equal(commit.status, 409);
    assert.equal(await count(env, "expenses"), 0);
  });

  test("after 0017 an old pending batch keeps its hash, defaults to pending lines, and is decidable per line and committable", async () => {
    const { db, env, carIds } = await oldEnv();
    const old = await oldBatch(env, carIds);
    db.exec(loadMigrationSql("0017_expense_entry_decisions.sql"));

    const listed = await call(env, "GET", adminPath);
    assert.equal(listed.status, 200, listed.text);
    const batches = listed.data?.batches as LineBatch[];
    assert.equal(batches.length, 1);
    const batch = batches[0];
    assert.equal(batch.id, old.id);
    assert.equal(batch.summaryHash, old.hash, "the summary hash does not change");
    assert.equal(batch.version, 1);
    assert.equal(batch.status, "pending");
    assert.deepEqual(batch.entries.map((entry) => entry.decision), ["pending", "pending", "pending", "pending"]);

    const decided = await decideLines(env, batch, [[1, "approved"], [2, "approved"], [3, "approved"], [4, "declined"]]);
    assert.equal(decided.status, 200, decided.text);
    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${old.id}/commit`, { summaryHash: old.hash });
    assert.equal(committed.status, 201, committed.text);
    assert.equal(await count(env, "expenses"), 3);
    assert.equal(await count(env, "team_write_log"), 3);
    assert.equal((await team(env, EXPENSE, "POST", `/expense-batches/${old.id}/commit`, { summaryHash: old.hash })).status, 409);
  });

  test("a batch the old code already approved or rejected is backfilled by 0017 and still commits", async () => {
    const { db, env, carIds } = await oldEnv();
    const approved = await oldBatch(env, carIds, "approved");
    const rejected = await oldBatch(env, carIds, "rejected");
    db.exec(loadMigrationSql("0017_expense_entry_decisions.sql"));
    assert.deepEqual((await currentBatch(env, approved.id)).entries.map((entry) => entry.decision), ["approved", "approved", "approved", "approved"]);
    assert.deepEqual((await currentBatch(env, rejected.id)).entries.map((entry) => entry.decision), ["declined", "declined", "declined", "declined"]);
    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${approved.id}/commit`, { summaryHash: approved.hash });
    assert.equal(committed.status, 201, committed.text);
    assert.equal(await count(env, "expenses"), 4);
    assert.equal((await team(env, EXPENSE, "POST", `/expense-batches/${rejected.id}/commit`, { summaryHash: rejected.hash })).status, 409);
    // The backfill is idempotent.
    db.exec(loadMigrationSql("0017_expense_entry_decisions.sql").split("-- Backfill")[1].replace(/^[^\n]*\n/, ""));
    assert.equal(await count(env, "expenses"), 4);
  });

  test("a 0016-style pending batch still works if 0018 is applied before 0017 (the go-live order after PR #71)", async () => {
    const { db, env, carIds } = await oldEnv();
    const old = await oldBatch(env, carIds);
    db.exec(loadMigrationSql("0018_expense_files.sql"));
    // New code before 0017 still answers migration_pending (the decision column is missing).
    const pending = await team(env, EXPENSE, "GET", `/expense-batches/${old.id}`);
    assert.equal(pending.status, 409);
    assert.equal(pending.data?.reason, "migration_pending");
    db.exec(loadMigrationSql("0017_expense_entry_decisions.sql"));
    const listed = await call(env, "GET", adminPath);
    assert.equal(listed.status, 200, listed.text);
    const batch = (listed.data?.batches as LineBatch[])[0];
    assert.equal(batch.id, old.id);
    assert.equal(batch.summaryHash, old.hash, "the summary hash does not change after 0018 or 0017");
    assert.deepEqual(batch.entries.map((entry) => entry.decision), ["pending", "pending", "pending", "pending"]);
    const decided = await decideLines(env, batch, [[1, "approved"], [2, "approved"], [3, "approved"], [4, "declined"]]);
    assert.equal(decided.status, 200, decided.text);
    const committed = await team(env, EXPENSE, "POST", `/expense-batches/${old.id}/commit`, { summaryHash: old.hash });
    assert.equal(committed.status, 201, committed.text);
    assert.equal(await count(env, "expenses"), 3);
    assert.equal(await count(env, "team_write_log"), 3);
  });

  test("a batch the old code approved after 0017 was applied (lines still pending) is refused, not half-written", async () => {
    const { db, env, carIds } = await oldEnv();
    const old = await oldBatch(env, carIds);
    db.exec(loadMigrationSql("0017_expense_entry_decisions.sql"));
    // What the 0016 code does on approve: only the batch row changes.
    await requireDb(env)
      .prepare(`UPDATE expense_requests SET status = 'approved', decided_at = '2026-12-05T20:00:00.000Z', version = 2 WHERE id = ?`)
      .bind(old.id)
      .run();
    const refused = await team(env, EXPENSE, "POST", `/expense-batches/${old.id}/commit`, { summaryHash: old.hash });
    assert.equal(refused.status, 409);
    assert.equal(refused.data?.reason, "lines_undecided");
    assert.equal(await count(env, "expenses"), 0);
  });
});

describe("migration 0017", () => {
  test("only adds the two entry columns and a backfill; the summary hash column is untouched", () => {
    const sql = readFileSync("migrations/0017_expense_entry_decisions.sql", "utf8");
    const statements = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    assert.deepEqual(
      [...statements.matchAll(/^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\s+(\w+)\s*(\w+)?/gim)].map((m) => `${m[1]} ${m[2]} ${m[3] ?? ""}`.trim().toUpperCase()),
      ["ALTER TABLE EXPENSE_REQUEST_ENTRIES", "ALTER TABLE EXPENSE_REQUEST_ENTRIES", "UPDATE EXPENSE_REQUEST_ENTRIES SET", "UPDATE EXPENSE_REQUEST_ENTRIES SET"]
    );
    assert.doesNotMatch(statements, /\bDROP\b|\bDELETE\b|summary_hash/i);
    assert.match(statements, /ADD COLUMN decision TEXT NOT NULL DEFAULT 'pending'/);
    assert.match(statements, /ADD COLUMN decided_at TEXT/);
  });

  test("the approval page decides per line, sends the hash and version, and keeps the Approve all / Decline all shortcuts", () => {
    const page = readFileSync("app/admin/expense-approvals/expense-approvals.tsx", "utf8");
    assert.match(page, /\/decisions/);
    assert.match(page, /summaryHash: batch\.summaryHash/);
    assert.match(page, /version: batch\.version/);
    assert.match(page, /Approve all/);
    assert.match(page, /Decline all/);
    assert.match(page, /Approve line/);
    assert.match(page, /Decline line/);
  });
});

describe("pending approval line count (admin nav badge)", () => {
  const entry = (carId: number, cents: number, note = "Roamly") => ({
    carId,
    entryDate: "2026-11-30",
    category: "insurance",
    amountCents: cents,
    note,
  });

  test("counts pending lines in non-expired pending batches, and hides expired and decided lines", async () => {
    const env = teamEnv();
    const carA = await seedCar(env, "NAV-A1");
    const carB = await seedCar(env, "NAV-B1", "Model 3");
    const first = await propose(env, [entry(carA, 17482), entry(carB, 16572), entry(carA, 16664), entry(carB, 7474)]);
    assert.equal(first.status, 201, first.text);
    assert.equal(await countPendingApprovalLines(requireDb(env)), 4);

    const listed = await call(env, "GET", adminPath);
    assert.equal(listed.status, 200);
    assert.equal(listed.data?.pendingLineCount, 4);
    const light = await call(env, "GET", `${adminPath}?countOnly=1`);
    assert.equal(light.status, 200);
    assert.equal(light.data?.pendingLineCount, 4);
    assert.equal(light.data?.batches, undefined);

    // A second batch adds to the total.
    const second = await propose(env, [entry(carA, 1000, "second")]);
    assert.equal(second.status, 201, second.text);
    assert.equal(await countPendingApprovalLines(requireDb(env)), 5);
    assert.equal((await call(env, "GET", `${adminPath}?countOnly=1`)).data?.pendingLineCount, 5);

    // Deciding two lines of the first batch leaves those out of the count; the batch is still pending.
    const decided = await call(env, "POST", `${adminPath}/${first.batch.id}/decisions`, {
      summaryHash: first.batch.summaryHash,
      version: first.batch.version,
      decisions: [
        { position: 1, decision: "approved" },
        { position: 2, decision: "declined" },
      ],
    });
    assert.equal(decided.status, 200, decided.text);
    assert.equal(await countPendingApprovalLines(requireDb(env)), 3);

    // Expiring the second batch drops its remaining pending line.
    await requireDb(env)
      .prepare("UPDATE expense_requests SET expires_at = ? WHERE id = ?")
      .bind("2020-01-01T00:00:00.000Z", second.batch.id)
      .run();
    assert.equal(await countPendingApprovalLines(requireDb(env)), 2);

    // Once every remaining line is decided, the count is 0 (badge hidden).
    const rest = (decided.data?.batch as { version: number }).version;
    const done = await call(env, "POST", `${adminPath}/${first.batch.id}/decisions`, {
      summaryHash: first.batch.summaryHash,
      version: rest,
      decisions: [
        { position: 3, decision: "approved" },
        { position: 4, decision: "approved" },
      ],
    });
    assert.equal(done.status, 200, done.text);
    assert.equal(await countPendingApprovalLines(requireDb(env)), 0);
    assert.equal((await call(env, "GET", `${adminPath}?countOnly=1`)).data?.pendingLineCount, 0);
    assert.equal((await call(env, "GET", adminPath)).data?.pendingLineCount, 0);
  });

  test("the count endpoint is admin-only: team tokens get 401, non-admins get 403", async () => {
    const env = teamEnv();
    const carId = await seedCar(env, "NAV-AUTH");
    const proposed = await propose(env, [entry(carId, 1000)]);
    assert.equal(proposed.status, 201, proposed.text);

    const signedOut: PortalEnv = { DB: env.DB, PORTAL_TEAM_TOKEN: FULL, PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE };
    assert.equal((await call(signedOut, "GET", `${adminPath}?countOnly=1`)).status, 401);
    assert.equal((await call(signedOut, "GET", adminPath)).status, 401);

    for (const token of [EXPENSE, FULL, READ]) {
      const viaToken = await handlePortal(
        new Request(`http://127.0.0.1${adminPath}?countOnly=1`, {
          headers: { authorization: `Bearer ${token}`, "x-agent-name": AGENT },
        }),
        signedOut
      );
      assert.equal(viaToken.status, 401, token.slice(0, 1));
    }

    const owner = await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: "dealer.partner@example.com" });
    assert.equal(owner.status, 201, owner.text);
    const nonAdmin = await call({ ...env, PORTAL_DEV_EMAIL: "dealer.partner@example.com" }, "GET", `${adminPath}?countOnly=1`);
    assert.equal(nonAdmin.status, 403);
    assert.equal(nonAdmin.data?.error, "forbidden");
    assert.equal(nonAdmin.data?.reason, "not_admin");
    const nonAdminList = await call({ ...env, PORTAL_DEV_EMAIL: "dealer.partner@example.com" }, "GET", adminPath);
    assert.equal(nonAdminList.status, 403);

    const admin = await call(env, "GET", `${adminPath}?countOnly=1`);
    assert.equal(admin.status, 200);
    assert.equal(admin.data?.pendingLineCount, 1);
  });
});
