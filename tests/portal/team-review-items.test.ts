/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
// Team review items: list, read, and dismiss. Synthetic data only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1 } from "./memory-d1";
import { devEnv, PANAMERICA, requireDb } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";
const AGENT = "Helm test";

const GUEST_EMAIL = "zelda.quixote@example.test";
const GUEST_PHONE = "555-867-5309";

function teamEnv(db?: PortalD1): PortalEnv {
  return devEnv(PANAMERICA, {
    ...(db ? { DB: db } : {}),
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  });
}

type Res = { status: number; data: Record<string, any> | null; text: string };

async function send(
  env: PortalEnv,
  token: string | null,
  method: string,
  path: string,
  init: { json?: unknown; agent?: string | null } = {}
): Promise<Res> {
  const headers = new Headers();
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (init.agent !== null) headers.set("x-agent-name", init.agent ?? AGENT);
  let body: string | undefined;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const response = await handlePortal(new Request("http://127.0.0.1/api/portal/team" + path, { method, headers, body }), env);
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

async function rows(db: PortalD1, sql: string): Promise<unknown[]> {
  const result = await db.prepare(sql).bind().all<Record<string, unknown>>();
  return result.results;
}

async function seed(env: PortalEnv): Promise<{ carId: number; importId: number; openId: number; resolvedId: number }> {
  const db = requireDb(env);
  const car = await db
    .prepare(
      `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin)
       VALUES (1, 2022, 'Testmake', 'Testmodel', 'White', 'REV001', '1TSTCAR0000000091')`
    )
    .bind()
    .run();
  const carId = Number(car.meta?.last_row_id);
  const imported = await db
    .prepare(
      `INSERT INTO trip_imports (platform, original_filename, row_count, status, created_by, committed_at)
       VALUES ('wheelbase', 'review.csv', 1, 'committed', 1, '2026-12-01T00:00:00.000Z')`
    )
    .bind()
    .run();
  const importId = Number(imported.meta?.last_row_id);
  await db
    .prepare(
      `INSERT INTO trip_import_rows (
         import_id, row_number, external_trip_id, start_date, end_date, status_raw,
         payout_cents, counts_as_income, match_status, car_id
       ) VALUES (?, 1, '17284424', '2026-11-01', '2026-11-03', 'Owner Cancelled', -72, 0, 'matched', ?)`
    )
    .bind(importId, carId)
    .run();
  await db
    .prepare(
      `INSERT INTO trips (
         car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, import_id
       ) VALUES (?, 'wheelbase', '17284424', '2026-11-01', '2026-11-03', 'Owner Cancelled', 0, -72, ?)`
    )
    .bind(carId, importId)
    .run();
  await db
    .prepare(
      `INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, payout_cents, platform_fees_cents)
       VALUES ('17284424', 'fp-review-1', 'Full Reservation Charge', -72, 0)`
    )
    .bind()
    .run();
  await db
    .prepare(
      `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, created_by)
       VALUES (?, '2026-11', '2026-12-01', 1000, 1)`
    )
    .bind(carId)
    .run();
  const openDetail = JSON.stringify({
    bookingId: "17284424",
    reason: "cancelled_clawback_mismatch",
    Status: "Owner Cancelled",
    note: "call " + GUEST_EMAIL + " " + GUEST_PHONE,
  });
  const open = await db
    .prepare(
      `INSERT INTO import_review_items (import_id, row_number, kind, external_trip_id, type_raw, detail)
       VALUES (?, 1, 'unparsed', '17284424', ?, ?)`
    )
    .bind(importId, "Clawback " + GUEST_EMAIL, openDetail)
    .run();
  const resolved = await db
    .prepare(
      `INSERT INTO import_review_items (import_id, row_number, kind, external_trip_id, type_raw, detail)
       VALUES (?, 2, 'unknown_type', '17284424', 'Remainder Charge', ?)`
    )
    .bind(
      importId,
      JSON.stringify({
        bookingId: "17284424",
        resolved_at: "2026-12-09T02:22:39.000Z",
        resolved_as: "payout",
      })
    )
    .run();
  return {
    carId,
    importId,
    openId: Number(open.meta?.last_row_id),
    resolvedId: Number(resolved.meta?.last_row_id),
  };
}

beforeEach(() => resetTeamRateLimit());

describe("team review items", () => {
  test("read token can GET open items and one item; guest email and phone are redacted", async () => {
    const env = teamEnv();
    const ids = await seed(env);
    const listed = await send(env, READ, "GET", `/review-items?status=open&importId=${ids.importId}&carId=${ids.carId}`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.data!.items.length, 1);
    assert.equal(listed.data!.items[0].id, ids.openId);
    assert.equal(listed.data!.items[0].status, "open");
    assert.equal(listed.data!.items[0].detail.reason, "cancelled_clawback_mismatch");
    assert.equal(listed.text.includes(GUEST_EMAIL), false);
    assert.equal(listed.text.includes(GUEST_PHONE), false);
    assert.equal(listed.text.includes("867-5309"), false);

    const one = await send(env, READ, "GET", `/review-items/${ids.openId}`);
    assert.equal(one.status, 200, one.text);
    assert.equal(one.data!.item.id, ids.openId);
    assert.equal(one.data!.item.carId, ids.carId);
    assert.equal(one.text.includes(GUEST_EMAIL), false);
    assert.match(one.data!.item.typeRaw, /\[redacted\]/);
  });

  test("read token cannot dismiss; expense and payout tokens are 403", async () => {
    const env = teamEnv();
    const ids = await seed(env);
    const readPost = await send(env, READ, "POST", `/review-items/${ids.openId}/dismiss`, {
      json: { note: "clawback does not match" },
    });
    assert.equal(readPost.status, 403);
    assert.equal(readPost.data!.error, "read_only_token");

    for (const token of [EXPENSE, PAYOUT, OPS]) {
      const get = await send(env, token, "GET", "/review-items?status=open");
      assert.equal(get.status, 403, get.text);
      const post = await send(env, token, "POST", `/review-items/${ids.openId}/dismiss`, {
        json: { note: "clawback does not match" },
      });
      assert.equal(post.status, 403, post.text);
    }
    const row = await requireDb(env)
      .prepare("SELECT detail FROM import_review_items WHERE id = ?")
      .bind(ids.openId)
      .first<{ detail: string }>();
    assert.equal(row!.detail.includes("resolved_at"), false);
  });

  test("dismiss changes only the review item and writes one audit row", async () => {
    const env = teamEnv();
    const ids = await seed(env);
    const db = requireDb(env);
    const before = {
      trips: await rows(db, "SELECT * FROM trips ORDER BY id"),
      payments: await rows(db, "SELECT * FROM wheelbase_payments ORDER BY id"),
      payouts: await rows(db, "SELECT * FROM payouts ORDER BY id"),
    };
    const dismissed = await send(env, FULL, "POST", `/review-items/${ids.openId}/dismiss`, {
      json: { note: "Checked with Chris: clawback stays unmatched. Call " + GUEST_EMAIL },
    });
    assert.equal(dismissed.status, 200, dismissed.text);
    assert.equal(dismissed.data!.idempotent, false);
    assert.equal(dismissed.data!.item.status, "dismissed");
    assert.equal(dismissed.data!.item.resolvedAs, "dismissed");
    assert.equal(String(dismissed.data!.item.dismissNote).includes(GUEST_EMAIL), false);
    assert.match(String(dismissed.data!.item.dismissNote), /\[redacted\]/);
    assert.equal(typeof dismissed.data!.writeLogId, "number");

    assert.deepEqual(await rows(db, "SELECT * FROM trips ORDER BY id"), before.trips);
    assert.deepEqual(await rows(db, "SELECT * FROM wheelbase_payments ORDER BY id"), before.payments);
    assert.deepEqual(await rows(db, "SELECT * FROM payouts ORDER BY id"), before.payouts);

    const log = await db
      .prepare(
        `SELECT agent_name, action, car_id, entity_id, before_json, after_json
         FROM team_write_log WHERE id = ?`
      )
      .bind(dismissed.data!.writeLogId)
      .first<{ agent_name: string; action: string; car_id: number; entity_id: number; before_json: string; after_json: string }>();
    assert.equal(log!.agent_name, AGENT);
    assert.equal(log!.action, "trip_import.review_dismiss");
    assert.equal(Number(log!.car_id), ids.carId);
    assert.equal(Number(log!.entity_id), ids.openId);
    assert.equal(log!.before_json.includes(GUEST_EMAIL), false);
    assert.equal(log!.after_json.includes(GUEST_EMAIL), false);
    assert.match(log!.after_json, /dismissed/);

    const open = await send(env, FULL, "GET", "/review-items?status=open");
    assert.equal(open.data!.items.some((item: { id: number }) => item.id === ids.openId), false);
  });

  test("dismiss is idempotent when the item is already dismissed", async () => {
    const env = teamEnv();
    const ids = await seed(env);
    const first = await send(env, FULL, "POST", `/review-items/${ids.openId}/dismiss`, {
      json: { note: "clawback does not match the credit" },
    });
    assert.equal(first.status, 200, first.text);
    const second = await send(env, FULL, "POST", `/review-items/${ids.openId}/dismiss`, {
      json: { note: "clawback does not match the credit" },
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.data!.idempotent, true);
    assert.equal(second.data!.item.status, "dismissed");
    const logs = await requireDb(env)
      .prepare("SELECT COUNT(*) AS n FROM team_write_log WHERE action = 'trip_import.review_dismiss'")
      .bind()
      .first<{ n: number }>();
    assert.equal(Number(logs?.n), 1);
  });

  test("dismiss is 409 when the item was resolved another way", async () => {
    const env = teamEnv();
    const ids = await seed(env);
    const refused = await send(env, FULL, "POST", `/review-items/${ids.resolvedId}/dismiss`, {
      json: { note: "trying to dismiss a reapplied row" },
    });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.data!.reason, "resolved_otherwise");
    const row = await requireDb(env)
      .prepare("SELECT detail FROM import_review_items WHERE id = ?")
      .bind(ids.resolvedId)
      .first<{ detail: string }>();
    assert.match(row!.detail, /"resolved_as":"payout"/);
    const logs = await requireDb(env)
      .prepare("SELECT COUNT(*) AS n FROM team_write_log WHERE action = 'trip_import.review_dismiss'")
      .bind()
      .first<{ n: number }>();
    assert.equal(Number(logs?.n), 0);
  });

  test("dismiss requires X-Agent-Name and a 10 to 500 character note", async () => {
    const env = teamEnv();
    const ids = await seed(env);
    const missing = await send(env, FULL, "POST", `/review-items/${ids.openId}/dismiss`, {
      json: { note: "clawback does not match" },
      agent: null,
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.data!.error, "agent_name_required");
    const short = await send(env, FULL, "POST", `/review-items/${ids.openId}/dismiss`, { json: { note: "too short" } });
    assert.equal(short.status, 400);
  });

  test("before migration 0054, dismiss is 409 migration_pending and GET still works", async () => {
    const env = teamEnv(createMemoryD1({ skip: ["0054_team_review_item_dismiss.sql", "0055_team_maintenance_file_upload.sql", "0058_team_manager_setup_write_log.sql"] }));
    const ids = await seed(env);
    const listed = await send(env, READ, "GET", "/review-items?status=open");
    assert.equal(listed.status, 200, listed.text);
    const dismissed = await send(env, FULL, "POST", `/review-items/${ids.openId}/dismiss`, {
      json: { note: "clawback does not match the credit" },
    });
    assert.equal(dismissed.status, 409, dismissed.text);
    assert.equal(dismissed.data!.reason, "migration_pending");
    const row = await requireDb(env)
      .prepare("SELECT detail FROM import_review_items WHERE id = ?")
      .bind(ids.openId)
      .first<{ detail: string }>();
    assert.equal(row!.detail.includes("resolved_at"), false);
  });
});

describe("migration 0054", () => {
  test("is pinned and lets a review dismiss log with a null car id", async () => {
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../migrations/0054_team_review_item_dismiss.sql"));
    assert.equal(
      createHash("sha256").update(sql).digest("hex"),
      "af753bbc91a3702a815f33f98d82f749fb71ded9cd6d46e09c9b7145178b57ae"
    );
    const db = createMemoryD1();
    await db
      .prepare(
        "INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json) VALUES ('Helm', 'trip_import.review_dismiss', NULL, 22, '{}', '{}')"
      )
      .run();
    const row = await db
      .prepare("SELECT car_id, entity_id FROM team_write_log WHERE action = 'trip_import.review_dismiss'")
      .first<{ car_id: number | null; entity_id: number }>();
    assert.equal(row!.car_id, null);
    assert.equal(Number(row!.entity_id), 22);
  });
});
