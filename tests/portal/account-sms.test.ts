/**
 * Account phone and SMS consent (migration 0055). Synthetic numbers only.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { SMS_CONSENT_SOURCE, SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "../../lib/portal/sms-consent";
import { randomToken, sha256Hex } from "../../lib/portal/codec";
import { insertSession } from "../../lib/portal/db";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { formatPhoneDisplay, parsePhone } from "../../lib/portal/phone";
import { SESSION_COOKIE } from "../../lib/portal/session";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1 } from "./memory-d1";
import { call, DEALER, PANAMERICA, request, requireDb } from "./support";

const PATH = "/api/portal/account/sms";
const OPT_OUT = "/api/portal/account/sms/opt-out";
const MIGRATION = "0055_account_phone_sms.sql";
const FULL = "f".repeat(24) + "-full-team-token-0123456789";
const MANAGER_EMAIL = "mia.manager@example.test";

function adminEnv(extra: Partial<PortalEnv> = {}): PortalEnv {
  return { DB: createMemoryD1(), PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA, ...extra };
}

function as(env: PortalEnv, email: string): PortalEnv {
  return { ...env, PORTAL_DEV_EMAIL: email };
}

async function addOwner(env: PortalEnv, name: string, email: string): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/owners", { name, email });
  assert.equal(created.status, 201, created.text);
  return (created.data?.owner as { id: number }).id;
}

async function smsRow(env: PortalEnv, id: number) {
  return requireDb(env)
    .prepare(
      `SELECT phone, sms_opt_in, sms_opt_in_at, sms_opt_out_at, sms_consent_version, sms_consent_source FROM owners WHERE id = ?`
    )
    .bind(id)
    .first<Record<string, unknown>>();
}

describe("phone E.164 normalization", () => {
  test("US numbers default to +1 and punctuation is stripped", () => {
    for (const raw of ["3055550100", "(305) 555-0100", "305-555-0100", "1-305-555-0100", "+1 305 555 0100", "  +13055550100  "]) {
      const parsed = parsePhone(raw);
      assert.equal(parsed.ok, true, raw);
      if (parsed.ok) assert.equal(parsed.value, "+13055550100", raw);
    }
    assert.equal(formatPhoneDisplay("+13055550100"), "(305) 555-0100");
  });

  test("blank is allowed; letters, short numbers, and invalid US numbers are refused", () => {
    assert.deepEqual(parsePhone(""), { ok: true, value: null });
    assert.deepEqual(parsePhone("   "), { ok: true, value: null });
    assert.deepEqual(parsePhone(null), { ok: true, value: null });
    for (const raw of ["555-0100", "123", "abcdefghij", "1055550100", "3050550100", "+0123", 3055550100]) {
      const parsed = parsePhone(raw);
      assert.equal(parsed.ok, false, String(raw));
      if (!parsed.ok) assert.match(parsed.error, /valid phone number/);
    }
  });

  test("a leading + keeps a non-US country code when it is valid E.164", () => {
    const parsed = parsePhone("+44 20 7946 0958");
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.value, "+442079460958");
  });
});

describe("account phone and SMS consent", () => {
  test("migration 0055 is additive nullable columns and does not rebuild owners", () => {
    const sql = readFileSync("migrations/" + MIGRATION, "utf8");
    assert.equal(createHash("sha256").update(sql).digest("hex"), "b0e648eed9ecbe22908e3c53cf1b526ecd8d7d4b404507b5e29a070b7ebe28b3");
    assert.match(sql, /ALTER TABLE owners ADD COLUMN phone TEXT/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN sms_opt_in INTEGER/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN sms_opt_in_at TEXT/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN sms_opt_out_at TEXT/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN sms_consent_version TEXT/);
    assert.match(sql, /ALTER TABLE owners ADD COLUMN sms_consent_source TEXT/);
    assert.doesNotMatch(sql, /CREATE TABLE|DROP TABLE|INSERT INTO/i);
  });

  test("a new account starts with no phone and SMS consent off", async () => {
    const env = adminEnv();
    const dealerId = await addOwner(env, "Dealer Partner", DEALER);
    const res = await call(as(env, DEALER), "GET", PATH);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data?.available, true);
    assert.equal(res.data?.phone, null);
    assert.equal(res.data?.smsOptIn, false);
    assert.equal(res.data?.smsOptInAt, null);
    assert.equal(res.data?.consentText, SMS_CONSENT_TEXT);
    const row = await smsRow(env, dealerId);
    assert.equal(row?.phone ?? null, null);
    assert.equal(Number(row?.sms_opt_in ?? 0), 0);
  });

  test("saving a phone normalizes to E.164 and does not opt the account in", async () => {
    const env = adminEnv();
    await addOwner(env, "Dealer Partner", DEALER);
    const saved = await call(as(env, DEALER), "PUT", PATH, { phone: "(305) 555-0100" });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.data?.phone, "+13055550100");
    assert.equal(saved.data?.smsOptIn, false);
    const invalid = await call(as(env, DEALER), "PUT", PATH, { phone: "not-a-phone" });
    assert.equal(invalid.status, 400);
    assert.equal((invalid.data?.fields as { phone?: string }).phone, "Enter a valid phone number, such as (305) 555\u20110100.");
    const still = await call(as(env, DEALER), "GET", PATH);
    assert.equal(still.data?.phone, "+13055550100");
  });

  test("consent requires a saved phone, records version source and opt-in time, and stays off by default", async () => {
    const env = adminEnv();
    const dealerId = await addOwner(env, "Dealer Partner", DEALER);
    const blocked = await call(as(env, DEALER), "PUT", PATH, { smsOptIn: true });
    assert.equal(blocked.status, 400, blocked.text);
    assert.match(String((blocked.data?.fields as { smsOptIn?: string }).smsOptIn), /phone number/);
    assert.equal((await smsRow(env, dealerId))?.sms_opt_in ?? 0, 0);

    await call(as(env, DEALER), "PUT", PATH, { phone: "3055550100" });
    const before = Date.now();
    const opted = await call(as(env, DEALER), "PUT", PATH, { smsOptIn: true });
    assert.equal(opted.status, 200, opted.text);
    assert.equal(opted.data?.smsOptIn, true);
    assert.equal(opted.data?.smsConsentVersion, SMS_CONSENT_VERSION);
    assert.equal(opted.data?.smsConsentSource, SMS_CONSENT_SOURCE);
    assert.equal(typeof opted.data?.smsOptInAt, "string");
    assert.ok(Date.parse(String(opted.data?.smsOptInAt)) >= before - 1000);
    const row = await smsRow(env, dealerId);
    assert.equal(Number(row?.sms_opt_in), 1);
    assert.equal(row?.sms_consent_source, "portal");
    assert.equal(row?.sms_consent_version, SMS_CONSENT_VERSION);
  });

  test("changing the phone resets consent to off and stamps opt-out", async () => {
    const env = adminEnv();
    const dealerId = await addOwner(env, "Dealer Partner", DEALER);
    const dealer = as(env, DEALER);
    await call(dealer, "PUT", PATH, { phone: "3055550100" });
    await call(dealer, "PUT", PATH, { smsOptIn: true });
    const changed = await call(dealer, "PUT", PATH, { phone: "7865550199" });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.data?.phone, "+17865550199");
    assert.equal(changed.data?.smsOptIn, false);
    assert.equal(typeof changed.data?.smsOptOutAt, "string");
    const sameRequest = await call(dealer, "PUT", PATH, { phone: "3055550100", smsOptIn: true });
    assert.equal(sameRequest.status, 400);
    const row = await smsRow(env, dealerId);
    assert.equal(row?.phone, "+17865550199");
    assert.equal(Number(row?.sms_opt_in), 0);
  });

  test("opt-out is one click, always available, and records the time", async () => {
    const env = adminEnv();
    await addOwner(env, "Dealer Partner", DEALER);
    const dealer = as(env, DEALER);
    const idle = await call(dealer, "POST", OPT_OUT, {});
    assert.equal(idle.status, 200, idle.text);
    assert.equal(idle.data?.smsOptIn, false);

    await call(dealer, "PUT", PATH, { phone: "3055550100" });
    await call(dealer, "PUT", PATH, { smsOptIn: true });
    const out = await call(dealer, "POST", OPT_OUT, {});
    assert.equal(out.status, 200, out.text);
    assert.equal(out.data?.smsOptIn, false);
    assert.equal(typeof out.data?.smsOptOutAt, "string");
    assert.equal(out.data?.phone, "+13055550100");
  });

  test("a manager-only account can save its own phone", async () => {
    const env = adminEnv();
    const db = requireDb(env);
    await db.prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Mia Manager', ?, 0)`).bind(MANAGER_EMAIL).run();
    const account = await db.prepare(`SELECT id FROM owners WHERE email = ?`).bind(MANAGER_EMAIL).first<{ id: number }>();
    await db.prepare(`INSERT INTO managers (name, created_by, account_id) VALUES ('Mia', 1, ?)`).bind(account?.id).run();
    const saved = await call(as(env, MANAGER_EMAIL), "PUT", PATH, { phone: "3055550144" });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.data?.phone, "+13055550144");
  });

  test("users cannot edit another account, and admin reads phone and consent without writing them", async () => {
    const env = adminEnv();
    const dealerId = await addOwner(env, "Dealer Partner", DEALER);
    await addOwner(env, "Other Owner", "other.owner@example.test");
    await call(as(env, DEALER), "PUT", PATH, { phone: "3055550100" });
    await call(as(env, DEALER), "PUT", PATH, { smsOptIn: true });

    const other = await call(as(env, "other.owner@example.test"), "GET", PATH);
    assert.equal(other.data?.phone, null);
    await call(as(env, "other.owner@example.test"), "PUT", PATH, { phone: "7865550100" });
    assert.equal((await smsRow(env, dealerId))?.phone, "+13055550100");

    const adminList = await call(env, "GET", "/api/portal/admin/owners");
    const dealer = (adminList.data?.owners as { id: number; phone: string | null; smsOptIn: boolean }[]).find((row) => row.id === dealerId);
    assert.equal(dealer?.phone, "+13055550100");
    assert.equal(dealer?.smsOptIn, true);

    const forbidden = await call(as(env, DEALER), "GET", "/api/portal/admin/owners");
    assert.equal(forbidden.status, 403);
  });

  test("writes need a session and CSRF; signed-out callers get 401", async () => {
    const db = createMemoryD1();
    const env: PortalEnv = { DB: db };
    await db.prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Dealer Partner', ?, 0)`).bind(DEALER).run();
    const dealer = await db.prepare(`SELECT id FROM owners WHERE email = ?`).bind(DEALER).first<{ id: number }>();
    const token = randomToken();
    const csrf = randomToken();
    const now = new Date();
    await insertSession(db, await sha256Hex(token), Number(dealer?.id), csrf, new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString());
    const cookie = `${SESSION_COOKIE}=${token}`;

    const signedOut = await handlePortal(request("PUT", PATH, { body: { phone: "3055550100" } }), env);
    assert.equal(signedOut.status, 401);

    const missing = await handlePortal(request("PUT", PATH, { body: { phone: "3055550100" }, headers: { cookie } }), env);
    assert.equal(missing.status, 403);
    assert.equal(((await missing.json()) as { reason?: string }).reason, "csrf");

    const wrong = await handlePortal(
      request("PUT", PATH, { body: { phone: "3055550100" }, headers: { cookie, "x-csrf-token": "wrong" } }),
      env
    );
    assert.equal(wrong.status, 403);

    const cross = await handlePortal(
      request("PUT", PATH, {
        body: { phone: "3055550100" },
        origin: "https://evil.example",
        headers: { cookie, "x-csrf-token": csrf },
      }),
      env
    );
    assert.equal(cross.status, 403);

    const ok = await handlePortal(
      request("PUT", PATH, { body: { phone: "3055550100" }, headers: { cookie, "x-csrf-token": csrf } }),
      env
    );
    assert.equal(ok.status, 200);
    const optOutMissing = await handlePortal(request("POST", OPT_OUT, { body: {}, headers: { cookie } }), env);
    assert.equal(optOutMissing.status, 403);
  });

  test("before migration 0055 the account page hides the form and writes answer migration_pending", async () => {
    const env: PortalEnv = {
      DB: createMemoryD1({ skip: [MIGRATION] }),
      PORTAL_DEV_AUTH: "1",
      PORTAL_DEV_EMAIL: PANAMERICA,
    };
    const read = await call(env, "GET", PATH);
    assert.equal(read.status, 200, read.text);
    assert.equal(read.data?.available, false);
    const write = await call(env, "PUT", PATH, { phone: "3055550100" });
    assert.equal(write.status, 409);
    assert.equal(write.data?.reason, "migration_pending");
  });
});

describe("team and admin SMS reads", () => {
  test("team owner GET includes phone and SMS consent; PATCH cannot change them; manager GET is read-only", async () => {
    resetTeamRateLimit();
    const env = adminEnv({ PORTAL_TEAM_TOKEN: FULL });
    const dealerId = await addOwner(env, "Dealer Partner", DEALER);
    await call(as(env, DEALER), "PUT", PATH, { phone: "3055550100" });
    await call(as(env, DEALER), "PUT", PATH, { smsOptIn: true });

    const headers = { authorization: `Bearer ${FULL}`, "x-agent-name": "Helm test" };
    const listed = await handlePortal(request("GET", "/api/portal/team/owners", { headers, origin: null }), env);
    const listedBody = (await listed.json()) as { owners: { id: number; phone: string | null; smsOptIn: boolean }[] };
    const profile = listedBody.owners.find((row) => row.id === dealerId);
    assert.equal(profile?.phone, "+13055550100");
    assert.equal(profile?.smsOptIn, true);

    const one = await handlePortal(request("GET", `/api/portal/team/owners/${dealerId}`, { headers, origin: null }), env);
    const oneBody = (await one.json()) as { owner: { phone: string; smsConsentSource: string } };
    assert.equal(oneBody.owner.phone, "+13055550100");
    assert.equal(oneBody.owner.smsConsentSource, "portal");

    const patch = await handlePortal(
      request("PATCH", `/api/portal/team/owners/${dealerId}`, { headers, origin: null, body: { phone: "+17865550199" } }),
      env
    );
    assert.equal(patch.status, 400);
    assert.equal((await smsRow(env, dealerId))?.phone, "+13055550100");

    const db = requireDb(env);
    const account = await db.prepare(`SELECT id FROM owners WHERE email = ?`).bind(DEALER).first<{ id: number }>();
    await db.prepare(`INSERT INTO managers (name, created_by, account_id) VALUES ('Dealer Mgr', 1, ?)`).bind(account?.id).run();
    const manager = await db.prepare(`SELECT id FROM managers WHERE name = 'Dealer Mgr'`).first<{ id: number }>();
    const mgr = await handlePortal(request("GET", `/api/portal/team/managers/${manager?.id}`, { headers, origin: null }), env);
    assert.equal(mgr.status, 200, await mgr.clone().text());
    const mgrBody = (await mgr.json()) as { manager: { phone: string; smsOptIn: boolean } };
    assert.equal(mgrBody.manager.phone, "+13055550100");
    assert.equal(mgrBody.manager.smsOptIn, true);

    const lookup = await handlePortal(request("GET", "/api/portal/team/managers", { headers, origin: null }), env);
    const lookupText = await lookup.text();
    assert.equal(lookupText.includes("+13055550100"), false);
    assert.equal(lookupText.includes("smsOptIn"), false);
  });
});
