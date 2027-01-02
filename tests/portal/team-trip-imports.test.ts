/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
// Headless Trip Import on the team connector (team-trip-imports.ts, migration 0032). Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { TURO_HEADERS } from "../../lib/portal/import/turo";
import { resetTeamRateLimit, TEAM_SCOPES } from "../../lib/portal/team";
import { scrubText } from "../../lib/portal/team-trip-imports";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, csvFile, devEnv, PANAMERICA, requireDb } from "./support";

const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const READ = "r".repeat(24) + "-read-team-token-0123456789";
const EXPENSE = "e".repeat(24) + "-expense-team-token-0123456789";
const PAYOUT = "p".repeat(24) + "-payout-team-token-0123456789";
const OPS = "o".repeat(24) + "-ops-payout-team-token-0123456789";
const AGENT = "Helm test";

// Synthetic guest data planted in every CSV. None of it may come back from a team route.
const GUEST_FIRST = "Zelda";
const GUEST_LAST = "Quixotefake";
const GUEST_EMAIL = "zelda.quixote@example.test";
const GUEST_PHONE = "(555) 867-5309";
const GUEST_PHONE_DASHED = "555-867-5309";
const GUEST_ADDRESS = "42 Hidden Lane";
const GUEST_CITY = "Faketown";
const GUEST_ZIP = "33999";
const PII = [GUEST_FIRST, GUEST_LAST, GUEST_EMAIL, GUEST_PHONE, GUEST_PHONE_DASHED, "867-5309", GUEST_ADDRESS, GUEST_CITY, GUEST_ZIP, "Test Guest"];

function fixture(name: string): string {
  return readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8");
}

/** Wheelbase reservations + transactions fixtures with guest name, phone, email and address filled in. */
function wheelbaseCsvs(): { reservations: string; transactions: string } {
  const reservations = fixture("wheelbase_reservations_fixture.csv").replaceAll(
    "Test,Guest,,,,,,,,",
    [GUEST_FIRST, GUEST_LAST, GUEST_PHONE, GUEST_EMAIL, GUEST_ADDRESS, "Apt 9", GUEST_CITY, "FL", GUEST_ZIP, ""].join(",")
  );
  const transactions = fixture("wheelbase_transactions_fixture.csv")
    .replaceAll("Test Guest", GUEST_FIRST + " " + GUEST_LAST)
    // A free-text column that IS kept in review detail: the scrub must still remove the email and phone.
    .replace("Legacy Adjustment,Adjustment,", "Legacy Adjustment,Adjustment per " + GUEST_EMAIL + " " + GUEST_PHONE_DASHED + ",");
  assert.ok(reservations.includes(GUEST_EMAIL) && transactions.includes(GUEST_LAST));
  return { reservations, transactions };
}

function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

function turoCsv(rows: Record<string, string>[]): string {
  return [TURO_HEADERS.join(","), ...rows.map((row) => TURO_HEADERS.map((h) => csvEscape(row[h] ?? "")).join(","))].join("\n");
}

function turoRow(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "Reservation ID": "T7000001",
    Guest: GUEST_FIRST + " " + GUEST_LAST,
    Vehicle: "2022 Test Model 3 (TEST001)",
    "Vehicle name": "2022 Test Model 3",
    "Vehicle id": "10001",
    VIN: "1TSTCAR0000000001",
    "Trip start": "2026-11-01 11:00 AM",
    "Trip end": "2026-11-04 03:30 PM",
    "Pickup location": GUEST_ADDRESS + ", " + GUEST_CITY + " FL " + GUEST_ZIP,
    "Return location": GUEST_ADDRESS,
    "Trip status": "Completed",
    "Trip price": "$400.00",
    "Total earnings": "$380.00",
    ...overrides,
  };
}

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

async function send(env: PortalEnv, token: string | null, method: string, path: string, init: { body?: BodyInit; json?: unknown; agent?: string | null } = {}): Promise<Res> {
  const headers = new Headers();
  if (token !== null) headers.set("authorization", "Bearer " + token);
  if (init.agent !== null) headers.set("x-agent-name", init.agent ?? AGENT);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const response = await handlePortal(new Request("http://127.0.0.1/api/portal/team" + path, { method, headers, body }), env);
  const text = await response.text();
  return { status: response.status, data: text ? (JSON.parse(text) as Record<string, any>) : null, text };
}

function wheelbaseForm(): FormData {
  const { reservations, transactions } = wheelbaseCsvs();
  const form = new FormData();
  form.set("reservations", csvFile("wheelbase_reservations.csv", reservations));
  form.set("transactions", csvFile("wheelbase_transactions.csv", transactions));
  return form;
}

async function uploadWheelbase(env: PortalEnv, token = FULL): Promise<Res> {
  return send(env, token, "POST", "/imports", { body: wheelbaseForm() });
}

function turoForm(rows: Record<string, string>[]): FormData {
  const form = new FormData();
  form.set("platform", "turo");
  form.set("file", csvFile("trip_earnings_export.csv", turoCsv(rows)));
  return form;
}

let plate = 0;
async function addCar(env: PortalEnv, licensePlate: string, vin?: string): Promise<number> {
  plate += 1;
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1,
    year: 2022,
    make: "Testmake",
    model: "Testmodel",
    color: "White",
    licensePlate,
    vin: vin ?? "9TSTCAR" + String(plate).padStart(10, "0"),
  });
  assert.equal(created.status, 201, created.text);
  return (created.data?.car as { id: number }).id;
}

async function count(env: PortalEnv, table: string, where = "1 = 1", ...binds: unknown[]): Promise<number> {
  const row = await requireDb(env).prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE " + where).bind(...binds).first<{ n: number }>();
  return Number(row?.n ?? 0);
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

function assertNoPii(res: Res, where: string) {
  for (const needle of PII) assert.equal(res.text.includes(needle), false, where + " leaked " + JSON.stringify(needle));
}

async function writeLog(env: PortalEnv) {
  return (
    await requireDb(env)
      .prepare("SELECT agent_name, action, car_id, entity_id, after_json FROM team_write_log WHERE action LIKE 'trip_import.%' ORDER BY id")
      .bind()
      .all<{ agent_name: string; action: string; car_id: number | null; entity_id: number; after_json: string | null }>()
  ).results;
}

beforeEach(() => resetTeamRateLimit());

describe("team trip import: Wheelbase (2 CSVs)", () => {
  test("preview -> unresolved 409 -> match -> commit -> idempotent re-upload -> discard, all logged with the agent", async () => {
    const env = teamEnv();
    const car1 = await addCar(env, "TEST001");
    const car2 = await addCar(env, "TEST002");
    const car3 = await addCar(env, "OTHER03"); // the Rio row (Rio-TEST003) matches nothing until matched by hand

    const preview = await uploadWheelbase(env);
    assert.equal(preview.status, 201, preview.text);
    const p = preview.data!;
    assert.equal(typeof p.importId, "number");
    assert.equal(p.import.platform, "wheelbase");
    assert.equal(p.import.status, "preview");
    assert.equal(p.import.counts.total, 3);
    assert.equal(p.import.counts.matched, 2);
    assert.equal(p.import.counts.unmatched, 1);
    assert.equal(p.import.counts.alreadyImported, 0);
    assert.equal(p.readyToCommit, false);
    assert.equal(p.rows.find((r: any) => r.externalTripId === "90000001").carId, car1);
    assert.equal(p.rows.find((r: any) => r.externalTripId === "90000002").carId, car2);
    const legacy = p.reviewItems.find((item: any) => item.typeRaw === "Legacy Adjustment");
    assert.ok(legacy);
    // The planted email and phone sat in an allow-listed column (Charge Type): kept, but redacted.
    assert.equal(legacy.detail["Charge Type"], "Adjustment per [redacted] [redacted]");
    assert.equal("Reservation" in legacy.detail, false);
    assertNoPii(preview, "POST /imports (wheelbase)");

    const blocked = await send(env, FULL, "POST", "/imports/" + p.importId + "/commit");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data?.reason, "unresolved_rows");
    assert.equal(await count(env, "trips", "platform = 'wheelbase'"), 0);

    const rio = p.unmatched[0];
    const badCar = await send(env, FULL, "POST", "/imports/" + p.importId + "/rows/" + rio.id + "/match", { json: { carId: 9999 } });
    assert.equal(badCar.status, 400);
    const matched = await send(env, FULL, "POST", "/imports/" + p.importId + "/rows/" + rio.id + "/match", { json: { carId: car3 } });
    assert.equal(matched.status, 200, matched.text);
    assert.equal(matched.data?.readyToCommit, true);
    assert.equal(matched.data?.import.counts.unmatched, 0);
    assertNoPii(matched, "row match");

    const got = await send(env, FULL, "GET", "/imports/" + p.importId);
    assert.equal(got.status, 200);
    assertNoPii(got, "GET /imports/:id (wheelbase)");

    const committed = await send(env, FULL, "POST", "/imports/" + p.importId + "/commit");
    assert.equal(committed.status, 200, committed.text);
    assert.deepEqual(committed.data?.summary, { inserted: 3, updated: 0, skipped: 0, skippedInvalid: 0, skippedClosedPeriod: 0 });
    assert.deepEqual(committed.data?.skippedClosedPeriod, []);
    assert.equal(committed.data?.import.status, "committed");
    assertNoPii(committed, "commit");
    assert.equal(await count(env, "trips", "platform = 'wheelbase'"), 3);

    const again = await send(env, FULL, "POST", "/imports/" + p.importId + "/commit");
    assert.equal(again.status, 409);
    assert.equal(again.data?.reason, "import_closed");

    // Same two CSVs again: every row is flagged alreadyImported and the commit updates in place.
    const second = await uploadWheelbase(env);
    assert.equal(second.status, 201, second.text);
    const s = second.data!;
    assert.equal(s.import.counts.alreadyImported, 3);
    assert.equal(s.import.counts.new, 0);
    assert.equal(s.alreadyImported.length, 3);
    for (const row of s.unmatched) {
      const m = await send(env, FULL, "POST", "/imports/" + s.importId + "/rows/" + row.id + "/match", { json: { carId: car3 } });
      assert.equal(m.status, 200);
    }
    const recommit = await send(env, FULL, "POST", "/imports/" + s.importId + "/commit");
    assert.equal(recommit.status, 200, recommit.text);
    assert.equal(recommit.data?.summary.inserted, 0);
    assert.equal(recommit.data?.summary.updated, 3);
    assert.equal(await count(env, "trips", "platform = 'wheelbase'"), 3);
    const payments = await count(env, "wheelbase_payments");

    const third = await uploadWheelbase(env);
    const discarded = await send(env, FULL, "POST", "/imports/" + third.data!.importId + "/discard");
    assert.equal(discarded.status, 200, discarded.text);
    assert.equal(discarded.data?.import.status, "discarded");
    const afterDiscard = await send(env, FULL, "POST", "/imports/" + third.data!.importId + "/commit");
    assert.equal(afterDiscard.status, 409);
    assert.equal(afterDiscard.data?.reason, "import_closed");
    assert.equal(await count(env, "trips", "platform = 'wheelbase'"), 3);
    assert.equal(await count(env, "wheelbase_payments"), payments);

    const log = await writeLog(env);
    assert.deepEqual(
      log.map((row) => row.action),
      [
        "trip_import.preview",
        "trip_import.row_match",
        "trip_import.commit",
        "trip_import.preview",
        ...s.unmatched.map(() => "trip_import.row_match"),
        "trip_import.commit",
        "trip_import.preview",
        "trip_import.discard",
      ]
    );
    for (const row of log) assert.equal(row.agent_name, AGENT);
    const commitRow = log.find((row) => row.action === "trip_import.commit")!;
    assert.equal(Number(commitRow.entity_id), p.importId);
    assert.equal(commitRow.car_id, null);
    assert.equal(JSON.parse(commitRow.after_json ?? "{}").inserted, 3);
    assert.equal(Number(log[1].car_id), car3);
    for (const row of log) for (const needle of PII) assert.equal((row.after_json ?? "").includes(needle), false);

    // The team write-log route still reads trip_import rows (car_id null).
    const feed = await send(env, FULL, "GET", "/write-log?limit=50");
    assert.equal(feed.status, 200);
    assert.ok(feed.data?.entries.some((e: any) => e.action === "trip_import.commit" && e.carId === null));
  });

  test("skip a row, discard an invalid row, not_invalid guard, and commit counts the skipped row", async () => {
    const env = teamEnv();
    await addCar(env, "TEST001");
    await addCar(env, "TEST002");
    const preview = await uploadWheelbase(env);
    const p = preview.data!;
    const rio = p.unmatched[0];
    const matchedRow = p.rows.find((r: any) => r.matchStatus === "matched");

    const notInvalid = await send(env, FULL, "POST", "/imports/" + p.importId + "/rows/" + matchedRow.id + "/discard");
    assert.equal(notInvalid.status, 409);
    assert.equal(notInvalid.data?.reason, "not_invalid");

    const skipped = await send(env, FULL, "POST", "/imports/" + p.importId + "/rows/" + rio.id + "/skip");
    assert.equal(skipped.status, 200, skipped.text);
    assert.equal(skipped.data?.readyToCommit, true);
    assert.equal(skipped.data?.invalid.length, 1);

    const committed = await send(env, FULL, "POST", "/imports/" + p.importId + "/commit");
    assert.equal(committed.status, 200, committed.text);
    assert.equal(committed.data?.summary.inserted, 2);
    assert.equal(committed.data?.summary.skippedInvalid, 1);
    assert.equal(committed.data?.summary.skipped, 1);

    const next = await uploadWheelbase(env);
    const row = next.data!.unmatched[0];
    await send(env, FULL, "POST", "/imports/" + next.data!.importId + "/rows/" + row.id + "/skip");
    const gone = await send(env, FULL, "POST", "/imports/" + next.data!.importId + "/rows/" + row.id + "/discard");
    assert.equal(gone.status, 200, gone.text);
    assert.equal(gone.data?.rows.length, 2);
    const missing = await send(env, FULL, "POST", "/imports/" + next.data!.importId + "/rows/" + row.id + "/skip");
    assert.equal(missing.status, 404);
    const actions = (await writeLog(env)).map((r) => r.action);
    assert.ok(actions.includes("trip_import.row_skip") && actions.includes("trip_import.row_discard"));
  });

  test("a matched row missing its status is refused as 409 bad_row and nothing is written", async () => {
    const env = teamEnv();
    await addCar(env, "TEST001");
    await addCar(env, "TEST002");
    await addCar(env, "TEST003");
    const p = (await uploadWheelbase(env)).data!;
    assert.equal(p.import.counts.unmatched, 0);
    await requireDb(env).prepare("UPDATE trip_import_rows SET status_raw = NULL WHERE import_id = ? AND external_trip_id = '90000001'").bind(p.importId).run();
    const res = await send(env, FULL, "POST", "/imports/" + p.importId + "/commit");
    assert.equal(res.status, 409);
    assert.equal(res.data?.reason, "bad_row");
    assert.equal(await count(env, "trips"), 0);
    assert.equal((await writeLog(env)).filter((r) => r.action === "trip_import.commit").length, 0);
  });
});

describe("team trip import: Turo (1 CSV)", () => {
  test("multipart preview -> commit; JSON body works too; no guest data comes back", async () => {
    const env = teamEnv();
    const car = await addCar(env, "TEST001", "1TSTCAR0000000001");
    const preview = await send(env, FULL, "POST", "/imports", { body: turoForm([turoRow()]) });
    assert.equal(preview.status, 201, preview.text);
    assert.equal(preview.data?.import.platform, "turo");
    assert.equal(preview.data?.rows[0].carId, car);
    assertNoPii(preview, "POST /imports (turo)");
    const got = await send(env, FULL, "GET", "/imports/" + preview.data!.importId);
    assertNoPii(got, "GET /imports/:id (turo)");
    const committed = await send(env, FULL, "POST", "/imports/" + preview.data!.importId + "/commit");
    assert.equal(committed.status, 200, committed.text);
    assert.equal(committed.data?.summary.inserted, 1);
    assert.equal(await count(env, "trips", "platform = 'turo' AND car_id = ?", car), 1);

    // The MCP sends JSON ({platform, csv, filename}); a re-send is the same trip, updated in place.
    const viaJson = await send(env, FULL, "POST", "/imports", {
      json: { platform: "turo", filename: "trip_earnings_export.csv", csv: turoCsv([turoRow({ "Total earnings": "$390.00" })]) },
    });
    assert.equal(viaJson.status, 201, viaJson.text);
    assert.equal(viaJson.data?.rows[0].alreadyImported, true);
    assertNoPii(viaJson, "POST /imports (turo json)");
    const recommit = await send(env, FULL, "POST", "/imports/" + viaJson.data!.importId + "/commit");
    assert.equal(recommit.data?.summary.updated, 1);
    assert.equal(await count(env, "trips", "platform = 'turo'"), 1);
  });

  test("an empty or unrecognized upload is a 400 and stages nothing", async () => {
    const env = teamEnv();
    const empty = await send(env, FULL, "POST", "/imports", { json: {} });
    assert.equal(empty.status, 400);
    const junk = await send(env, FULL, "POST", "/imports", { json: { csv: "a,b\n1,2" } });
    assert.equal(junk.status, 400);
    assert.equal(await count(env, "trip_imports"), 0);
    assert.equal(await count(env, "team_write_log"), 0);
  });

  test("a row in a closed period is skipped on commit (skippedClosedPeriod) and not written", async () => {
    const env = teamEnv();
    const car = await addCar(env, "TEST001", "1TSTCAR0000000001");
    const db = requireDb(env);
    const history = await db.prepare("SELECT id FROM car_assignment_history WHERE car_id = ? ORDER BY id LIMIT 1").bind(car).first<{ id: number }>();
    await db
      .prepare(
        "INSERT INTO car_closing_snapshots (car_id, history_id, role, party_id, window_start, window_end, closed_through_month, " +
          "car_net_cents, pool_balance_cents, income_cents, expense_cents, fee_cents, payouts_cents, statement_json, content_sha256, created_by) " +
          "VALUES (?, ?, 'owner', 1, '2026-10-01', '2026-12-01', '2026-11', 0, 0, 0, 0, 0, 0, '{}', ?, 1)"
      )
      .bind(car, history?.id, "0".repeat(64))
      .run();
    const preview = await send(env, FULL, "POST", "/imports", { body: turoForm([turoRow()]) });
    assert.equal(preview.status, 201, preview.text);
    const committed = await send(env, FULL, "POST", "/imports/" + preview.data!.importId + "/commit");
    assert.equal(committed.status, 200, committed.text);
    assert.equal(committed.data?.summary.inserted, 0);
    assert.equal(committed.data?.summary.skippedClosedPeriod, 1);
    assert.equal(committed.data?.skippedClosedPeriod[0].reason, "period_closed");
    assert.equal(await count(env, "trips"), 0);
  });
});

describe("team trip import: token scope", () => {
  const routes: [string, string][] = [
    ["POST", "/imports"],
    ["GET", "/imports/1"],
    ["POST", "/imports/1/rows/1/match"],
    ["POST", "/imports/1/rows/1/skip"],
    ["POST", "/imports/1/rows/1/discard"],
    ["POST", "/imports/1/commit"],
    ["POST", "/imports/1/discard"],
  ];

  test("payout and ops payout tokens: 403 payout_token_scope on every route, before D1", async () => {
    for (const token of [PAYOUT, OPS]) {
      for (const [method, path] of routes) {
        resetTeamRateLimit();
        const { env, touches } = countingEnv(teamEnv());
        const res = await send(env, token, method, path, method === "POST" ? { json: { carId: 1 } } : {});
        assert.equal(res.status, 403, method + " " + path);
        assert.equal(res.data?.reason, "payout_token_scope", method + " " + path);
        assert.equal(touches(), 0, method + " " + path + " touched D1");
      }
    }
  });

  test("expense token: 403 trip_import_scope; read token: 403 read_only_token on POST, trip_import_scope on GET", async () => {
    for (const [method, path] of routes) {
      resetTeamRateLimit();
      const { env, touches } = countingEnv(teamEnv());
      const expense = await send(env, EXPENSE, method, path, method === "POST" ? { json: {} } : {});
      assert.equal(expense.status, 403, "expense " + method + " " + path);
      assert.equal(expense.data?.reason, "trip_import_scope");
      const read = await send(env, READ, method, path, method === "POST" ? { json: {} } : {});
      assert.equal(read.status, 403, "read " + method + " " + path);
      if (method === "POST") assert.equal(read.data?.error, "read_only_token");
      else assert.equal(read.data?.reason, "trip_import_scope");
      assert.equal(touches(), 0);
    }
  });

  test("no token is 401, the full token needs X-Agent-Name, and whoami lists the new scope", async () => {
    const env = teamEnv();
    for (const [method, path] of routes) {
      resetTeamRateLimit();
      assert.equal((await send(env, null, method, path)).status, 401, method + " " + path);
      assert.equal((await send(env, "x".repeat(40), method, path)).status, 401);
    }
    resetTeamRateLimit();
    const noAgent = await send(env, FULL, "POST", "/imports", { json: {}, agent: null });
    assert.equal(noAgent.status, 400);
    assert.equal(noAgent.data?.error, "agent_name_required");
    const who = await send(env, FULL, "GET", "/whoami");
    assert.equal(who.data?.tokenScope, "full");
    assert.match(TEAM_SCOPES.full, /trip_imports:read,trip_imports:write/);
    assert.equal(who.data?.scope, TEAM_SCOPES.full);
    const missing = await send(env, FULL, "GET", "/imports/424242");
    assert.equal(missing.status, 404);
    const wrongMethod = await send(env, FULL, "GET", "/imports");
    assert.equal(wrongMethod.status, 405);
  });
});

describe("team trip import: migration 0032", () => {
  test("before 0032 every POST is 409 migration_pending and nothing is staged; GET still answers", async () => {
    // 0053 rebuilds team_write_log from the 0032 schema, so a pre-0032 database must not apply it either.
    const env = teamEnv(createMemoryD1({ skip: ["0032_team_trip_imports.sql", "0053_business_expense_write_log.sql", "0054_team_review_item_dismiss.sql", "0055_team_maintenance_file_upload.sql", "0058_team_manager_setup_write_log.sql"] }));
    await addCar(env, "TEST001", "1TSTCAR0000000001");
    const res = await send(env, FULL, "POST", "/imports", { body: turoForm([turoRow()]) });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.data?.error, "migration_pending");
    assert.equal(await count(env, "trip_imports"), 0);
    for (const path of ["/imports/1/commit", "/imports/1/discard", "/imports/1/rows/1/skip"]) {
      assert.equal((await send(env, FULL, "POST", path)).data?.error, "migration_pending");
    }
    assert.equal((await send(env, FULL, "GET", "/imports/1")).status, 404);
  });

  test("0032 keeps every write-log row and id, allows trip_import actions, and keeps car_id required elsewhere", async () => {
    const db = createMemoryD1({ through: "0031" });
    const env = teamEnv(db);
    const car = await addCar(env, "TEST001");
    db.exec(
      "INSERT INTO team_write_log (id, agent_name, action, car_id, entity_id, before_json, after_json) VALUES (41, 'Old', 'expense.create', " +
        car +
        ", 7, NULL, '{}')"
    );
    db.exec(loadMigrationSql("0032_team_trip_imports.sql"));
    const kept = await db.prepare("SELECT id, agent_name, action, car_id FROM team_write_log").bind().all<{ id: number; agent_name: string; action: string; car_id: number }>();
    assert.deepEqual(kept.results.map((r) => [Number(r.id), r.agent_name, r.action, Number(r.car_id)]), [[41, "Old", "expense.create", car]]);
    db.exec("INSERT INTO team_write_log (agent_name, action, car_id, entity_id) VALUES ('Helm', 'trip_import.commit', NULL, 1)");
    assert.throws(() => db.exec("INSERT INTO team_write_log (agent_name, action, car_id, entity_id) VALUES ('Helm', 'expense.create', NULL, 1)"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO team_write_log (agent_name, action, car_id, entity_id) VALUES ('Helm', 'trip_import.nope', NULL, 1)"), /CHECK/);
    const sql = loadMigrationSql("0032_team_trip_imports.sql");
    assert.doesNotMatch(sql, /DELETE\s+FROM|UPDATE\s+\w+\s+SET/i);
  });
});

describe("team trip import: scrub", () => {
  test("emails and phone numbers are redacted; dates, money and ids are left alone", () => {
    assert.equal(scrubText("per " + GUEST_EMAIL + " or " + GUEST_PHONE + " / +1 555.867.5309"), "per [redacted] or [redacted] / [redacted]");
    for (const keep of ["2026-11-04", "$436.00", "90000001", "1TSTCAR0000000001", "Rio-TEST003", "0001-01-01"]) {
      assert.equal(scrubText(keep), keep);
    }
  });
});
