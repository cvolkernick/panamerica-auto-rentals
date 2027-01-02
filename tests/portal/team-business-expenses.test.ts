/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
/**
 * Team connector: GET and PATCH /api/portal/team/business-expenses/:id.
 * Synthetic names only. Receipt bytes are a tiny PDF header, never a real receipt.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { MAX_ENTRY_CENTS } from "../../lib/portal/team-store";
import { resetTeamRateLimit, TEAM_SCOPES } from "../../lib/portal/team";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { PANAMERICA, request } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";
const AGENT = "Helm test";
const DEALER = "dealer.partner@example.com";
const BIZ = { name: "Shop vacuum", category: "Equipment & Cleaning", amountCents: 8999, entryDate: "2026-12-10", note: "Costco" };
const PDF = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0x01, 0x02]);

class FakeBucket {
  objects = new Map<string, Uint8Array>();
  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.objects.set(key, value instanceof Uint8Array ? value.slice() : new Uint8Array(value.slice(0)));
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

type Res = { status: number; data: Record<string, any> | null; headers: Headers };

async function read(response: Response): Promise<Res> {
  const text = await response.text();
  let data: Record<string, any> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, any>) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, headers: response.headers };
}

async function portal(env: PortalEnv, email: string, method: string, path: string, body?: unknown) {
  return read(await handlePortal(request(method, path, { body, origin: null }), { ...env, PORTAL_DEV_EMAIL: email }));
}

async function team(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  options: { body?: unknown; form?: FormData; agent?: string | null; headers?: Record<string, string> } = {}
) {
  const headers = new Headers(options.headers);
  if (options.agent !== null) headers.set("x-agent-name", options.agent ?? AGENT);
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const body = options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  return read(await handlePortal(new Request("http://127.0.0.1/api/portal/team" + path, { method, headers, body }), env));
}

async function updatedAt(env: PortalEnv, id: number): Promise<string> {
  const got = await team(env, FULL, "GET", "/business-expenses/" + id);
  assert.equal(got.status, 200, JSON.stringify(got.data));
  return String(got.data!.entry.updatedAt);
}

type Fixture = { env: PortalEnv; db: MemoryD1; carId: number };

async function fixture(options: { skip?: string[] } = {}): Promise<Fixture> {
  const db = createMemoryD1({ skip: options.skip });
  const env: PortalEnv = {
    DB: db,
    PORTAL_DEV_AUTH: "1",
    PORTAL_DEV_EMAIL: PANAMERICA,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
    RECEIPTS: new FakeBucket(),
  };
  const owner = await portal(env, PANAMERICA, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
  assert.equal(owner.status, 201);
  const car = await portal(env, PANAMERICA, "POST", "/api/portal/admin/cars", {
    ownerId: owner.data!.owner.id,
    year: 2024,
    make: "Testmake",
    model: "Testmodel",
    color: "White",
    licensePlate: "TST-5101",
    vin: "1TSTCAR0000005101",
  });
  assert.equal(car.status, 201);
  return { env, db, carId: Number(car.data!.car.id) };
}

async function count(db: PortalD1, table: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM " + table).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

beforeEach(() => resetTeamRateLimit());

describe("team business expenses: GET and PATCH one entry", () => {
  test("GET returns the create shape, including receipt metadata; unknown id is 404", async () => {
    const f = await fixture();
    const form = new FormData();
    form.set("data", JSON.stringify(BIZ));
    form.set("file", new File([PDF() as unknown as BlobPart], "costco.pdf", { type: "application/pdf" }));
    const created = await team(f.env, FULL, "POST", "/business-expenses", { form });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const id = created.data!.entry.id;

    const got = await team(f.env, FULL, "GET", "/business-expenses/" + id);
    assert.equal(got.status, 200, JSON.stringify(got.data));
    assert.deepEqual(got.data!.entry, created.data!.entry);
    assert.equal(got.headers.get("etag"), '"' + got.data!.entry.updatedAt + '"');
    assert.equal(got.data!.entry.receipt.name, "costco.pdf");
    assert.equal(Object.keys(got.data!.entry).sort().join(","), "amountCents,category,createdAt,entryDate,id,name,note,receipt,updatedAt");

    const readGot = await team(f.env, READ, "GET", "/business-expenses/" + id);
    assert.equal(readGot.status, 200);
    assert.equal(readGot.data!.entry.id, id);

    assert.equal((await team(f.env, FULL, "GET", "/business-expenses/9999")).status, 404);
    assert.equal((await team(f.env, FULL, "GET", "/business-expenses/0")).status, 404);
    assert.equal((await team(f.env, FULL, "GET", "/business-expenses/abc")).status, 404);
  });

  test("GET auth: 401 without a token, 403 for expense and payout tokens, 400 without an agent name", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    const path = "/business-expenses/" + created.data!.entry.id;
    assert.equal((await team(f.env, null, "GET", path)).status, 401);
    const expense = await team(f.env, EXPENSE, "GET", path);
    assert.equal(expense.status, 403);
    assert.equal(expense.data!.reason, "business_financials_scope");
    const payout = await team(f.env, PAYOUT, "GET", path);
    assert.equal(payout.status, 403);
    assert.equal(payout.data!.reason, "payout_token_scope");
    const ops = await team(f.env, OPS, "GET", path);
    assert.equal(ops.status, 403);
    assert.equal(ops.data!.reason, "payout_token_scope");
    const noAgent = await team(f.env, FULL, "GET", path, { agent: null });
    assert.equal(noAgent.status, 400);
    assert.equal(noAgent.data!.error, "agent_name_required");
  });

  test("PATCH updates a subset in place, stamps updated_at, and keeps the receipt", async () => {
    const f = await fixture();
    const form = new FormData();
    form.set("data", JSON.stringify(BIZ));
    form.set("file", new File([PDF() as unknown as BlobPart], "costco.pdf", { type: "application/pdf" }));
    const created = await team(f.env, FULL, "POST", "/business-expenses", { form });
    const id = created.data!.entry.id;
    const before = await f.db
      .prepare("SELECT id, updated_at, updated_by, file_id FROM business_expenses WHERE id = ?")
      .bind(id)
      .first<{ id: number; updated_at: string; updated_by: number; file_id: number }>();
    assert.ok(before);

    const patched = await team(f.env, FULL, "PATCH", "/business-expenses/" + id, {
      body: { amountCents: 9100, note: null, expectedUpdatedAt: before!.updated_at },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    assert.equal(patched.data!.entry.id, id);
    assert.equal(patched.data!.entry.amountCents, 9100);
    assert.equal(patched.data!.entry.note, null);
    assert.equal(patched.data!.entry.name, "Shop vacuum");
    assert.equal(patched.data!.entry.category, "Equipment & Cleaning");
    assert.equal(patched.data!.entry.entryDate, "2026-12-10");
    assert.equal(patched.data!.entry.receipt.name, "costco.pdf");
    assert.equal(await count(f.db, "business_expenses"), 1);

    const after = await f.db
      .prepare("SELECT id, amount_cents, note, updated_at, updated_by, file_id FROM business_expenses WHERE id = ?")
      .bind(id)
      .first<{ id: number; amount_cents: number; note: string | null; updated_at: string; updated_by: number; file_id: number }>();
    assert.equal(after!.id, id);
    assert.equal(Number(after!.amount_cents), 9100);
    assert.equal(after!.note, null);
    assert.equal(Number(after!.file_id), Number(before!.file_id));
    assert.ok(after!.updated_by);
    assert.ok(after!.updated_at >= before!.updated_at);

    const renamed = await team(f.env, FULL, "PATCH", "/business-expenses/" + id, {
      body: { name: "Shop vac", category: "Supplies", entryDate: "2026-12-11", expectedUpdatedAt: after!.updated_at },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data!.entry.name, "Shop vac");
    assert.equal(renamed.data!.entry.category, "Supplies");
    assert.equal(renamed.data!.entry.entryDate, "2026-12-11");
    assert.equal(renamed.data!.entry.amountCents, 9100);
  });

  test("PATCH validation matches create: unknown fields, empty body, cents, date, lengths, PII, cap", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    const path = "/business-expenses/" + created.data!.entry.id;
    const stamp = created.data!.entry.updatedAt as string;

    const unknown = await team(f.env, FULL, "PATCH", path, { body: { owner: 1, expectedUpdatedAt: stamp } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.data!.fields.owner, "Unknown field.");

    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { amountCents: 0, expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { amountCents: 12.5, expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { amountCents: MAX_ENTRY_CENTS + 1, expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { entryDate: "2026-02-30", expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { entryDate: "12/10/2026", expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { name: " ", expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { name: "x".repeat(121), expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { category: "", expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { category: "x".repeat(61), expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { note: "x".repeat(501), expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { note: "call 239-555-0199", expectedUpdatedAt: stamp } })).status, 400);
    assert.equal((await team(f.env, FULL, "PATCH", path, { body: { name: "mail me@example.com", expectedUpdatedAt: stamp } })).status, 400);

    const still = await team(f.env, FULL, "GET", path);
    assert.equal(still.data!.entry.amountCents, 8999);
    assert.equal(still.data!.entry.name, "Shop vacuum");
  });

  test("PATCH auth matches create: read, expense and payout tokens are refused; unknown id is 404", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    const path = "/business-expenses/" + created.data!.entry.id;
    const body = { amountCents: 100 };

    const read = await team(f.env, READ, "PATCH", path, { body });
    assert.equal(read.status, 403);
    assert.equal(read.data!.error, "read_only_token");
    const expense = await team(f.env, EXPENSE, "PATCH", path, { body });
    assert.equal(expense.status, 403);
    assert.equal(expense.data!.reason, "business_financials_scope");
    assert.equal((await team(f.env, PAYOUT, "PATCH", path, { body })).status, 403);
    assert.equal((await team(f.env, null, "PATCH", path, { body })).status, 401);
    assert.equal((await team(f.env, FULL, "PATCH", "/business-expenses/9999", { body })).status, 404);

    const put = await team(f.env, FULL, "PUT", path, { body });
    assert.equal(put.status, 405);
    assert.equal(put.headers.get("allow"), "GET, PATCH");
    assert.equal((await team(f.env, FULL, "DELETE", path)).status, 405);

    const still = await team(f.env, FULL, "GET", path);
    assert.equal(still.data!.entry.amountCents, 8999);
  });

  test("a closed car statement period does not freeze a business expense", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    const id = created.data!.entry.id;
    const history = await f.db
      .prepare("SELECT id, owner_id FROM car_assignment_history WHERE car_id = ? ORDER BY id LIMIT 1")
      .bind(f.carId)
      .first<{ id: number; owner_id: number }>();
    await f.db
      .prepare(
        "INSERT INTO car_closing_snapshots (car_id, history_id, role, party_id, window_start, window_end, closed_through_month, " +
          "car_net_cents, pool_balance_cents, income_cents, expense_cents, fee_cents, payouts_cents, statement_json, content_sha256, created_by) " +
          "VALUES (?, ?, 'owner', ?, '2026-12-01', '2027-01-01', '2026-12', 0, 0, 0, 0, 0, 0, '{}', ?, 1)"
      )
      .bind(f.carId, history!.id, history!.owner_id, "0".repeat(64))
      .run();

    await assert.rejects(
      f.db.prepare("INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by) VALUES (?, '2026-12-10', 'fuel', 100, null, 1)").bind(f.carId).run()
    );

    const patched = await team(f.env, FULL, "PATCH", "/business-expenses/" + id, {
      body: { amountCents: 9200, expectedUpdatedAt: await updatedAt(f.env, id) },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    assert.equal(patched.data!.entry.amountCents, 9200);
    assert.equal(patched.data!.entry.id, id);
  });

  test("whoami lists business_expenses:read for full and read tokens", async () => {
    const f = await fixture();
    assert.ok(TEAM_SCOPES.full.split(",").includes("business_expenses:read"));
    assert.ok(TEAM_SCOPES.full.split(",").includes("business_expenses:write"));
    assert.ok(TEAM_SCOPES.read.split(",").includes("business_expenses:read"));
    assert.equal(TEAM_SCOPES.read.split(",").includes("business_expenses:write"), false);
    assert.match((await team(f.env, FULL, "GET", "/whoami")).data!.scope, /business_expenses:read/);
    assert.match((await team(f.env, READ, "GET", "/whoami")).data!.scope, /business_expenses:read/);
  });

  test("PATCH writes one team_write_log row with only the changed fields", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    const id = created.data!.entry.id;
    const stamp = created.data!.entry.updatedAt as string;
    const patched = await team(f.env, FULL, "PATCH", "/business-expenses/" + id, {
      body: { amountCents: 9100, entryDate: "2026-12-12", expectedUpdatedAt: stamp },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    const rows = (
      await f.db
        .prepare("SELECT agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log WHERE action = 'business_expense.update'")
        .all<{ agent_name: string; action: string; car_id: number | null; entity_id: number; before_json: string; after_json: string }>()
    ).results;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent_name, AGENT);
    assert.equal(rows[0].car_id, null);
    assert.equal(Number(rows[0].entity_id), id);
    assert.deepEqual(JSON.parse(rows[0].before_json), { amountCents: 8999, entryDate: "2026-12-10" });
    assert.deepEqual(JSON.parse(rows[0].after_json), { amountCents: 9100, entryDate: "2026-12-12" });
  });

  test("PATCH requires If-Match or expectedUpdatedAt, and a stale value returns 409 with the current row", async () => {
    const f = await fixture();
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    const id = created.data!.entry.id;
    const path = "/business-expenses/" + id;
    const stamp = created.data!.entry.updatedAt as string;

    const missing = await team(f.env, FULL, "PATCH", path, { body: { amountCents: 9100 } });
    assert.equal(missing.status, 400);
    assert.equal((await team(f.env, FULL, "GET", path)).data!.entry.amountCents, 8999);

    const viaHeader = await team(f.env, FULL, "PATCH", path, {
      body: { category: "Supplies" },
      headers: { "if-match": '"' + stamp + '"' },
    });
    assert.equal(viaHeader.status, 200, JSON.stringify(viaHeader.data));
    assert.equal(viaHeader.data!.entry.category, "Supplies");
    const nextStamp = viaHeader.data!.entry.updatedAt as string;
    assert.notEqual(nextStamp, stamp);

    const stale = await team(f.env, FULL, "PATCH", path, { body: { amountCents: 1, expectedUpdatedAt: stamp } });
    assert.equal(stale.status, 409);
    assert.equal(stale.data!.reason, "stale");
    assert.equal(stale.data!.entry.amountCents, 8999);
    assert.equal(stale.data!.entry.category, "Supplies");
    assert.equal(stale.data!.entry.updatedAt, nextStamp);
    assert.equal(stale.headers.get("etag"), '"' + nextStamp + '"');
    assert.equal((await team(f.env, FULL, "GET", path)).data!.entry.amountCents, 8999);

    const logs = await f.db.prepare("SELECT COUNT(*) AS n FROM team_write_log WHERE action = 'business_expense.update'").first<{ n: number }>();
    assert.equal(Number(logs?.n), 1, "a stale PATCH writes no log row");
  });

  test("before migration 0053, PATCH is 409 migration_pending and GET still works", async () => {
    const f = await fixture({ skip: ["0053_business_expense_write_log.sql", "0054_team_review_item_dismiss.sql", "0055_team_maintenance_file_upload.sql", "0058_team_manager_setup_write_log.sql"] });
    const created = await team(f.env, FULL, "POST", "/business-expenses", { body: BIZ });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const id = created.data!.entry.id;
    const got = await team(f.env, FULL, "GET", "/business-expenses/" + id);
    assert.equal(got.status, 200);
    const patched = await team(f.env, FULL, "PATCH", "/business-expenses/" + id, {
      body: { amountCents: 9100, expectedUpdatedAt: got.data!.entry.updatedAt },
    });
    assert.equal(patched.status, 409);
    assert.equal(patched.data!.reason, "migration_pending");
    assert.equal((await team(f.env, FULL, "GET", "/business-expenses/" + id)).data!.entry.amountCents, 8999);
  });
});

describe("migration 0053", () => {
  test("is pinned and lets a business expense update log with a null car id", async () => {
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../migrations/0053_business_expense_write_log.sql"));
    assert.equal(createHash("sha256").update(sql).digest("hex"), "417e5bf1b87c51c05ab58b85d1e26067177de0aef70ad695632c5f373f61e279");
    const db = createMemoryD1();
    await db
      .prepare(
        "INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json) VALUES ('Helm', 'business_expense.update', NULL, 7, '{}', '{}')"
      )
      .run();
    const row = await db.prepare("SELECT car_id, entity_id FROM team_write_log WHERE action = 'business_expense.update'").first<{ car_id: number | null; entity_id: number }>();
    assert.equal(row!.car_id, null);
    assert.equal(Number(row!.entity_id), 7);
  });
});
