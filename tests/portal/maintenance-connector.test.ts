import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { recordExpenseThenLink } from "../../lib/portal/maintenance-display";
import { createMemoryD1 } from "./memory-d1";
import { adminEnv, moneyCounts, seedCar } from "./maintenance-fixture";
import { call, requireDb } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-token-0123456789ab";
const PAYOUT = "p".repeat(24) + "-payout-token-0123456789abc";
const OPS = "o".repeat(24) + "-ops-payout-token-012345678";
const AGENT = "Helm test";
const KEY = "retry-key-00000001";

function envFor(db = createMemoryD1()): PortalEnv {
  return {
    ...adminEnv(db),
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  };
}

async function team(env: PortalEnv, token: string, method: string, path: string, body?: unknown) {
  const headers = new Headers({ "x-agent-name": AGENT, authorization: `Bearer ${token}` });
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

function countingDb(db: PortalD1): { db: PortalD1; touches: () => number } {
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
  return { db: wrapped, touches: () => touches };
}

async function expenseCount(db: PortalD1): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM expenses`).first<{ n: number }>();
  return Number(row?.n);
}

describe("maintenance connector and record-expense", () => {
  beforeEach(() => resetTeamRateLimit());

  test("full token creates, links, and does not write the team log or a second expense", async () => {
    const db = createMemoryD1();
    const env = envFor(db);
    const carId = await seedCar(db, "M5-CONN", "5YJ3E1EA7MF000051");
    const before = await moneyCounts(db);
    const logBefore = await db.prepare(`SELECT COUNT(*) AS n FROM team_write_log`).first<{ n: number }>();

    const created = await team(env, FULL, "POST", `/cars/${carId}/maintenance`, {
      title: "Front tires",
      category: "tires",
      priority: "p1",
      status: "quoted",
      estimateCents: 54741,
    });
    assert.equal(created.status, 201, created.text);
    const item = created.data?.item as { id: number; source: string; agentName: string };
    assert.equal(item.source, "connector");
    assert.equal(item.agentName, AGENT);

    const expense = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
      entryDate: "2026-12-01",
      category: "maintenance",
      amountCents: 2500,
      note: "Pads",
    });
    assert.equal(expense.status, 201, expense.text);
    const expenseId = (expense.data?.expense as { id: number }).id;

    const linked = await team(env, FULL, "POST", `/maintenance/${item.id}/links`, {
      linkType: "expense",
      targetId: expenseId,
      documentKind: "invoice",
    });
    assert.equal(linked.status, 201, linked.text);
    const detail = await team(env, FULL, "GET", `/maintenance/${item.id}`);
    assert.equal(detail.status, 200, detail.text);
    const body = detail.data as {
      links: Array<{ targetId: number; amountCents: number }>;
      linkedTotalCents: number;
      events: Array<{ action: string; actorType: string; agentName: string | null }>;
    };
    assert.equal(body.links.length, 1);
    assert.equal(body.links[0].targetId, expenseId);
    assert.equal(body.linkedTotalCents, 2500);
    const linkEvent = body.events.find((event) => event.action === "link");
    assert.ok(linkEvent, JSON.stringify(body.events));
    assert.equal(linkEvent.actorType, "connector");
    assert.equal(linkEvent.agentName, AGENT);

    const again = await team(env, FULL, "POST", `/maintenance/${item.id}/links`, {
      linkType: "expense",
      targetId: expenseId,
      documentKind: "invoice",
    });
    assert.equal(again.status, 409, again.text);
    assert.equal((again.data as { reason?: string }).reason, "duplicate");

    const reimbursement = await team(env, FULL, "POST", `/maintenance/${item.id}/links`, {
      linkType: "manager_reimbursement",
      targetId: 999,
    });
    assert.equal(reimbursement.status, 409, reimbursement.text);
    assert.equal((reimbursement.data as { reason?: string }).reason, "connector_reimbursement");

    const reopen = await team(env, FULL, "POST", `/maintenance/${item.id}/reopen`, {});
    assert.equal(reopen.status, 409, reopen.text);
    assert.equal((reopen.data as { reason?: string }).reason, "bad_transition");

    const money = await moneyCounts(db);
    assert.equal(money.expenses, before.expenses + 1);
    assert.equal(money.expense_requests, before.expense_requests);
    assert.equal(money.manager_reimbursements, before.manager_reimbursements);
    assert.equal(money.payouts, before.payouts);
    const logAfter = await db.prepare(`SELECT COUNT(*) AS n FROM team_write_log`).first<{ n: number }>();
    assert.equal(Number(logAfter?.n), Number(logBefore?.n));
  });

  test("read token is GET only and other tokens are refused before D1", async () => {
    const db = createMemoryD1();
    const env = envFor(db);
    const listed = await team(env, READ, "GET", "/maintenance");
    assert.equal(listed.status, 200, listed.text);
    const denied = await team(env, READ, "POST", "/cars/1/maintenance", { title: "Tires", category: "tires" });
    assert.equal(denied.status, 403, denied.text);
    assert.equal((denied.data as { error?: string }).error, "read_only_token");

    const skipped = createMemoryD1({ skip: ["0036_maintenance.sql"] });
    const bare = envFor(skipped);
    const counted = countingDb(requireDb(bare));
    const blocked = { ...bare, DB: counted.db };
    for (const token of [EXPENSE, PAYOUT, OPS]) {
      const response = await team(blocked, token, "GET", "/maintenance");
      assert.equal(response.status, 403, response.text);
      assert.equal((response.data as { reason?: string }).reason, "maintenance_token_scope");
    }
    assert.equal(counted.touches(), 0);
    const pending = await team(bare, FULL, "GET", "/maintenance");
    assert.equal(pending.status, 409, pending.text);
    assert.equal((pending.data as { reason?: string }).reason, "migration_pending");
  });

  test("a retry of record-expense does not create a second expense", async () => {
    const db = createMemoryD1();
    const env = envFor(db);
    const carId = await seedCar(db, "M5-EXP", "5YJ3E1EA7MF000052");
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Brake pads",
      category: "brakes",
      status: "quoted",
      estimateCents: 18000,
    });
    assert.equal(created.status, 201, created.text);
    const itemId = (created.data?.item as { id: number }).id;
    const appr = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/approve`, { revision: 1 });
    assert.equal(appr.status, 200, appr.text);
    const body = {
      entryDate: "2026-12-02",
      amountCents: 18000,
      note: "Brake pads",
      idempotencyKey: KEY,
      documentKind: "receipt",
    };
    const first = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/record-expense`, body);
    assert.equal(first.status, 201, first.text);
    const expenseId = (first.data?.expense as { id: number }).id;
    assert.equal((first.data as { reused?: boolean }).reused, false);
    assert.equal(await expenseCount(db), 1);

    const retry = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/record-expense`, body);
    assert.equal(retry.status, 200, retry.text);
    assert.equal((retry.data?.expense as { id: number }).id, expenseId);
    assert.equal((retry.data as { reused?: boolean }).reused, true);
    assert.equal(await expenseCount(db), 1);
    const links = await db
      .prepare(`SELECT COUNT(*) AS n FROM maintenance_links WHERE item_id = ? AND unlinked_at IS NULL`)
      .bind(itemId)
      .first<{ n: number }>();
    assert.equal(Number(links?.n), 1);

    const linkId = (retry.data?.link as { id: number }).id;
    const removed = await call(env, "DELETE", `/api/portal/admin/maintenance/${itemId}/links/${linkId}`);
    assert.equal(removed.status, 200, removed.text);
    const relink = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/record-expense`, body);
    assert.equal(relink.status, 200, relink.text);
    assert.equal((relink.data?.expense as { id: number }).id, expenseId);
    assert.equal(await expenseCount(db), 1);
    const active = await db
      .prepare(`SELECT COUNT(*) AS n FROM maintenance_links WHERE item_id = ? AND unlinked_at IS NULL`)
      .bind(itemId)
      .first<{ n: number }>();
    assert.equal(Number(active?.n), 1);
  });

  test("record-expense without migration 0037 saves nothing", async () => {
    const db = createMemoryD1({ skip: ["0037_expense_idempotency.sql"] });
    const env = envFor(db);
    const carId = await seedCar(db, "M5-OLD", "5YJ3E1EA7MF000053");
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Battery",
      category: "battery",
      status: "quoted",
      estimateCents: 9000,
    });
    assert.equal(created.status, 201, created.text);
    const itemId = (created.data?.item as { id: number }).id;
    const appr = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/approve`, { revision: 1 });
    assert.equal(appr.status, 200, appr.text);
    const saved = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/record-expense`, {
      entryDate: "2026-12-02",
      amountCents: 9000,
      note: "Battery",
      idempotencyKey: KEY,
    });
    assert.equal(saved.status, 409, saved.text);
    assert.equal((saved.data as { reason?: string }).reason, "migration_pending");
    assert.equal(await expenseCount(db), 0);
  });

  test("the record-expense helper sends one idempotent request", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await recordExpenseThenLink(
      async (path, init) => {
        calls.push({ path, body: init?.body });
        return { ok: true, status: 201, data: { expense: { id: 8 } } };
      },
      {
        carId: 2,
        itemId: 4,
        entryDate: "2026-12-02",
        amount: "18.00",
        note: "Brake pads",
        idempotencyKey: KEY,
      }
    );
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/api/portal/admin/maintenance/4/record-expense");
    assert.equal((calls[0].body as { idempotencyKey: string }).idempotencyKey, KEY);
    assert.equal(calls.some((entry) => entry.path.includes("/expenses")), false);
  });
});


describe("record-expense idempotency key reuse", () => {
  test("the same key with a different amount, date or note is 409 and saves nothing; the same payload is reused", async () => {
    const db = createMemoryD1();
    const env = envFor(db);
    const carId = await seedCar(db, "M5-KEY", "5YJ3E1EA7MF000054");
    const created = await call(env, "POST", `/api/portal/admin/cars/${carId}/maintenance`, {
      title: "Wipers",
      category: "other",
      status: "quoted",
      estimateCents: 5000,
    });
    assert.equal(created.status, 201, created.text);
    const itemId = (created.data?.item as { id: number }).id;
    const appr = await call(env, "POST", `/api/portal/admin/maintenance/${itemId}/approve`, { revision: 1 });
    assert.equal(appr.status, 200, appr.text);
    const path = `/api/portal/admin/maintenance/${itemId}/record-expense`;
    const body = { entryDate: "2026-12-02", amountCents: 2500, note: "Wipers", idempotencyKey: "reuse-key-00000002" };
    const first = await call(env, "POST", path, body);
    assert.equal(first.status, 201, first.text);
    const expenseId = (first.data?.expense as { id: number }).id;

    for (const changed of [{ amountCents: 2600 }, { entryDate: "2026-12-03" }, { note: "Wiper blades" }]) {
      const again = await call(env, "POST", path, { ...body, ...changed });
      assert.equal(again.status, 409, again.text);
      assert.equal((again.data as { reason?: string }).reason, "idempotency_key_reused");
      assert.equal(await expenseCount(db), 1);
    }
    const amount = await db.prepare(`SELECT amount_cents FROM expenses WHERE id = ?`).bind(expenseId).first<{ amount_cents: number }>();
    assert.equal(Number(amount?.amount_cents), 2500);

    const same = await call(env, "POST", path, body);
    assert.equal(same.status, 200, same.text);
    assert.equal((same.data?.expense as { id: number }).id, expenseId);
    assert.equal((same.data as { reused?: boolean }).reused, true);
    assert.equal(await expenseCount(db), 1);
  });

  test("the record-expense helper explains a reused key", async () => {
    const result = await recordExpenseThenLink(
      async () => ({ ok: false, status: 409, data: { reason: "idempotency_key_reused" } as never }),
      { carId: 2, itemId: 4, entryDate: "2026-12-02", amount: "26.00", note: "Wipers", idempotencyKey: KEY }
    );
    assert.equal(result.ok, false);
    assert.match((result as { message: string }).message, /different date, amount or note/);
  });
});

