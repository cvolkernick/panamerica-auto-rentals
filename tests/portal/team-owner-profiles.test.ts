/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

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

function teamEnv(db: PortalD1): PortalEnv {
  return devEnv(PANAMERICA, {
    DB: db,
    PORTAL_TEAM_TOKEN: FULL,
    PORTAL_TEAM_READ_TOKEN: READ,
    PORTAL_TEAM_EXPENSE_TOKEN: EXPENSE,
    PORTAL_TEAM_PAYOUT_TOKEN: PAYOUT,
    PORTAL_TEAM_OPS_PAYOUT_TOKEN: OPS,
  });
}

async function team(env: PortalEnv, token: string | null, method: string, path: string, body?: unknown) {
  const h = new Headers({ "x-agent-name": AGENT });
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

async function ownerRow(env: PortalEnv, id: number) {
  return requireDb(env)
    .prepare(`SELECT id, name, email, is_admin, password_hash, created_at FROM owners WHERE id = ?`)
    .bind(id)
    .first<Record<string, any>>();
}

async function setup() {
  const env = teamEnv(createMemoryD1());
  const db = requireDb(env);
  await db.prepare(`UPDATE owners SET password_hash = 'hash-secret-1' WHERE id = 1`).run();
  await db
    .prepare(`INSERT INTO owners (id, name, email, is_admin, password_hash) VALUES (7, 'Nestor Soto', 'Nestor@Example.test', 0, 'hash-secret-7')`)
    .run();
  await db.prepare(`INSERT INTO owners (id, name, email, is_admin) VALUES (8, 'Owner Eight', 'eight@example.test', 0)`).run();
  return env;
}

const PROFILE_KEYS = [
  "createdAt",
  "email",
  "id",
  "name",
  "phone",
  "smsConsentSource",
  "smsConsentVersion",
  "smsOptIn",
  "smsOptInAt",
  "smsOptOutAt",
  "w9_required",
  "ytd_payouts",
];
const PATCH_KEYS = [
  "createdAt",
  "email",
  "id",
  "name",
  "phone",
  "smsConsentSource",
  "smsConsentVersion",
  "smsOptIn",
  "smsOptInAt",
  "smsOptOutAt",
];

beforeEach(() => resetTeamRateLimit());

describe("team owner profiles (full team token)", () => {
  test("GET /owners lists every owner with profile fields only", async () => {
    const env = await setup();
    const res = await team(env, FULL, "GET", "/owners");
    assert.equal(res.status, 200, res.text);
    const owners = res.data?.owners as Record<string, unknown>[];
    assert.ok(owners.length >= 3);
    for (const o of owners) assert.deepEqual(Object.keys(o).sort(), PROFILE_KEYS);
    const nestor = owners.find((o) => o.id === 7);
    assert.equal(nestor?.name, "Nestor Soto");
    assert.equal(nestor?.email, "nestor@example.test");
    assert.equal(typeof nestor?.createdAt, "string");
    assert.doesNotMatch(res.text, /hash-secret|password|is_admin|isAdmin|storedAdmin|owner_role|bank|taxId|ssn/i);
    assert.doesNotMatch(res.text, /"w9":/);
  });

  test("GET /owners/:id reads one profile; unknown id is 404", async () => {
    const env = await setup();
    const res = await team(env, FULL, "GET", "/owners/7");
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.data?.owner).sort(), PROFILE_KEYS);
    assert.equal(res.data?.owner.name, "Nestor Soto");
    const missing = await team(env, FULL, "GET", "/owners/999");
    assert.equal(missing.status, 404);
  });

  test("PATCH /owners/:id renames an owner (trimmed, whitespace collapsed) and changes nothing else", async () => {
    const env = await setup();
    const before = await ownerRow(env, 7);
    const res = await team(env, FULL, "PATCH", "/owners/7", { name: "  Nestor   Soto-Gonzalez " });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.data?.owner).sort(), PATCH_KEYS);
    assert.equal(res.data?.owner.name, "Nestor Soto-Gonzalez");
    const after = await ownerRow(env, 7);
    assert.equal(after?.name, "Nestor Soto-Gonzalez");
    assert.equal(after?.email, before?.email);
    assert.equal(after?.is_admin, before?.is_admin);
    assert.equal(after?.password_hash, before?.password_hash);
    const other = await ownerRow(env, 8);
    assert.equal(other?.name, "Owner Eight");
    const read = await team(env, FULL, "GET", "/owners/7");
    assert.equal(read.data?.owner.name, "Nestor Soto-Gonzalez");
  });

  test("PATCH validates name: empty, whitespace, non-string, too long, missing, bad JSON", async () => {
    const env = await setup();
    for (const body of [{ name: "" }, { name: "   " }, { name: 42 }, { name: null }, { name: "x".repeat(121) }, { name: "a\u0001b" }]) {
      const res = await team(env, FULL, "PATCH", "/owners/7", body);
      assert.equal(res.status, 400, JSON.stringify(body) + " " + res.text);
      assert.equal(res.data?.error, "validation");
    }
    assert.equal((await team(env, FULL, "PATCH", "/owners/7", {})).status, 400);
    assert.equal((await team(env, FULL, "PATCH", "/owners/7", [])).status, 400);
    assert.equal((await team(env, FULL, "PATCH", "/owners/7", "{not json")).status, 400);
    assert.equal((await ownerRow(env, 7))?.name, "Nestor Soto");
    const ok = await team(env, FULL, "PATCH", "/owners/7", { name: "x".repeat(120) });
    assert.equal(ok.status, 200, ok.text);
  });

  test("PATCH refuses sensitive, auth, role and financial fields, even alongside a valid name", async () => {
    const env = await setup();
    const forbidden = [
      "email", "password", "password_hash", "passwordHash", "isAdmin", "storedAdmin", "is_admin", "owner_role",
      "ownerRole", "roles", "public_display_name", "publicDisplayName", "bank", "bankAccount", "routingNumber",
      "payout", "payoutMethod", "taxId", "ssn", "w9", "token",
      "phone", "smsOptIn", "sms_opt_in", "smsOptInAt", "smsConsentVersion", "smsConsentSource",
    ];
    for (const key of forbidden) {
      for (const body of [{ [key]: "x" }, { name: "Changed", [key]: "x" }]) {
        const res = await team(env, FULL, "PATCH", "/owners/7", body);
        assert.equal(res.status, 400, key + " " + res.text);
        assert.equal(res.data?.fields?.[key], "Only name can be changed here.", key);
      }
    }
    const row = await ownerRow(env, 7);
    assert.equal(row?.name, "Nestor Soto");
    assert.equal(row?.email, "Nestor@Example.test");
  });

  test("PATCH unknown id is 404; other methods are 405", async () => {
    const env = await setup();
    assert.equal((await team(env, FULL, "PATCH", "/owners/999", { name: "Nobody" })).status, 404);
    assert.equal((await team(env, FULL, "PUT", "/owners", { name: "New" })).status, 405);
    assert.equal((await team(env, FULL, "DELETE", "/owners/7")).status, 405);
    assert.equal((await team(env, FULL, "PATCH", "/owners")).status, 405);
    assert.equal((await ownerRow(env, 7))?.name, "Nestor Soto");
  });
});

describe("team owner profiles: token scope isolation", () => {
  test("no token or an invalid token gets 401 on all three routes", async () => {
    const env = await setup();
    for (const token of [null, "x".repeat(40)]) {
      assert.equal((await team(env, token, "GET", "/owners")).status, 401);
      assert.equal((await team(env, token, "GET", "/owners/7")).status, 401);
      assert.equal((await team(env, token, "PATCH", "/owners/7", { name: "Hacked" })).status, 401);
    }
    assert.equal((await ownerRow(env, 7))?.name, "Nestor Soto");
  });

  test("read and expense tokens get 403 owner_profile_scope", async () => {
    const env = await setup();
    for (const token of [READ, EXPENSE]) {
      for (const [method, path, body] of [["GET", "/owners", undefined], ["GET", "/owners/7", undefined], ["PATCH", "/owners/7", { name: "X" }]] as const) {
        const res = await team(env, token, method, path, body);
        assert.equal(res.status, 403, `${token.slice(0, 1)} ${method} ${path}`);
        if (!(token === READ && method === "PATCH")) assert.equal(res.data?.reason, "owner_profile_scope");
      }
    }
    assert.equal((await ownerRow(env, 7))?.name, "Nestor Soto");
  });

  test("payout and ops payout tokens still get 403 payout_token_scope on the profile routes", async () => {
    const env = await setup();
    for (const token of [PAYOUT, OPS]) {
      for (const [method, path, body] of [["GET", "/owners", undefined], ["GET", "/owners/7", undefined], ["PATCH", "/owners/7", { name: "X" }]] as const) {
        const res = await team(env, token, method, path, body);
        assert.equal(res.status, 403, `${token.slice(0, 1)} ${method} ${path}`);
        assert.equal(res.data?.reason, "payout_token_scope");
      }
    }
    assert.equal((await ownerRow(env, 7))?.name, "Nestor Soto");
  });

  test("payout routes under /owners/:id stay locked: full, read, expense tokens 403 payout_token_only", async () => {
    const env = await setup();
    for (const id of [1, 6, 7]) {
      for (const token of [FULL, READ, EXPENSE]) {
        const res = await team(env, token, "GET", `/owners/${id}/fleet-statement?month=2026-11`);
        assert.equal(res.status, 403);
        assert.equal(res.data?.reason, "payout_token_only");
      }
      for (const token of [FULL, EXPENSE]) {
        const res = await team(env, token, "POST", `/owners/${id}/payouts`, {
          periodMonth: "2026-11", paidDate: "2026-12-01", amountCents: 100, reference: "XM-TXN-PROFILE",
        });
        assert.equal(res.status, 403);
        assert.equal(res.data?.reason, "payout_token_only");
      }
    }
    // Other owner sub-paths are not profile routes either.
    for (const path of ["/owners/7/w9", "/owners/7/payout-method", "/owners/7/invite"]) {
      const res = await team(env, FULL, "GET", path);
      assert.equal(res.status, 403, path);
      assert.equal(res.data?.reason, "payout_token_only", path);
    }
  });

  test("payout and ops payout tokens keep their own access: /whoami scope unchanged, statement route reachable", async () => {
    const env = await setup();
    assert.equal((await team(env, PAYOUT, "GET", "/whoami")).data?.tokenScope, "payout");
    assert.equal((await team(env, OPS, "GET", "/whoami")).data?.tokenScope, "ops_payout");
    assert.equal((await team(env, FULL, "GET", "/whoami")).data?.tokenScope, "full");
    // Ops payout token: any existing owner. The route answers (200) rather than a scope refusal.
    const ops = await team(env, OPS, "GET", "/owners/7/fleet-statement?month=2026-11");
    assert.notEqual(ops.status, 403, ops.text);
    // Payout token: owner 7 is not on the allow-list, so 404 as before (not a profile answer).
    const pay = await team(env, PAYOUT, "GET", "/owners/7/fleet-statement?month=2026-11");
    assert.equal(pay.status, 404, pay.text);
    // Payout token on unrelated team routes: unchanged 403 payout_token_scope.
    assert.equal((await team(env, PAYOUT, "GET", "/cars")).data?.reason, "payout_token_scope");
  });
});
