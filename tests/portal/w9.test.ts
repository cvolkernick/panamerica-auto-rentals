/**
 * W-9 phase 1 (docs/w9.md, migration 0015): owners and managers submit their own W-9, it is
 * stored encrypted, and admin can see who has one and open it. Fake tax IDs only: area 000 SSNs
 * and prefix-00 EINs are never issued.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { base64UrlEncode, randomToken, sha256Hex } from "../../lib/portal/codec";
import { insertSession } from "../../lib/portal/db";
import type { PortalEnv } from "../../lib/portal/env";
import { handlePortal } from "../../lib/portal/handler";
import { SESSION_COOKIE } from "../../lib/portal/session";
import { maskTin, parseW9Submission } from "../../lib/portal/w9";
import { importW9Key } from "../../lib/portal/w9-crypto";
import { createMemoryD1 } from "./memory-d1";
import { call, DEALER, PANAMERICA, request, requireDb } from "./support";

const FAKE_SSN = "000-12-3456";
const FAKE_SSN_DIGITS = "000123456";
const FAKE_EIN = "00-0001234";
const FAKE_EIN_DIGITS = "000001234";
const MANAGER_EMAIL = "mia.manager@example.com";

function newKey(): string {
  return base64UrlEncode(new Uint8Array(randomBytes(32)));
}

/** Pass null for no W9_ENCRYPTION_KEY. */
function baseEnv(key: string | null = newKey()): PortalEnv {
  return { DB: createMemoryD1(), PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: PANAMERICA, W9_ENCRYPTION_KEY: key ?? undefined };
}

function as(env: PortalEnv, email: string): PortalEnv {
  return { ...env, PORTAL_DEV_EMAIL: email };
}

async function addAccount(env: PortalEnv, name: string, email: string): Promise<number> {
  const result = await requireDb(env)
    .prepare(`INSERT INTO owners (name, email, is_admin) VALUES (?, ?, 0)`)
    .bind(name, email)
    .run();
  return Number(result.meta.last_row_id);
}

function form(overrides: Record<string, unknown> = {}) {
  return {
    legalName: "Test Person",
    businessName: "",
    classification: "individual",
    address1: "1 Example Way",
    address2: "",
    city: "Testville",
    state: "FL",
    zip: "00000",
    tinType: "ssn",
    tin: FAKE_SSN,
    signatureName: "Test Person",
    certify: true,
    ...overrides,
  };
}

async function storedRows(env: PortalEnv) {
  const result = await requireDb(env).prepare(`SELECT * FROM w9_forms`).bind().all<Record<string, unknown>>();
  return result.results;
}

describe("W-9 submit and read back", () => {
  test("save and read round trip, masked to the last 4", async () => {
    const env = baseEnv();
    const ownerId = await addAccount(env, "Dealer", DEALER);
    const dealer = as(env, DEALER);

    const empty = await call(dealer, "GET", "/api/portal/w9");
    assert.equal(empty.status, 200, empty.text);
    assert.equal(empty.data?.w9, null);

    const saved = await call(dealer, "PUT", "/api/portal/w9", form());
    assert.equal(saved.status, 200, saved.text);
    const w9 = saved.data?.w9 as Record<string, unknown>;
    assert.equal(w9.legalName, "Test Person");
    assert.equal(w9.businessName, null);
    assert.equal(w9.tinType, "ssn");
    assert.equal(w9.tinLast4, "3456");
    assert.equal(w9.tinMasked, "***-**-3456");
    assert.equal("tin" in w9, false);
    assert.doesNotMatch(saved.text, new RegExp(FAKE_SSN_DIGITS));
    assert.doesNotMatch(saved.text, new RegExp(FAKE_SSN));

    const read = await call(dealer, "GET", "/api/portal/w9");
    assert.equal(read.status, 200);
    const back = read.data?.w9 as Record<string, unknown>;
    assert.equal(back.legalName, "Test Person");
    assert.equal(back.city, "Testville");
    assert.equal(back.tinMasked, "***-**-3456");
    assert.equal(typeof back.submittedAt, "string");
    assert.doesNotMatch(read.text, new RegExp(FAKE_SSN_DIGITS));

    const rows = await storedRows(env);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].account_id), ownerId);
  });

  test("ciphertext in the database does not contain the tax ID or the name", async () => {
    const env = baseEnv();
    await addAccount(env, "Dealer", DEALER);
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    const [row] = await storedRows(env);
    const everything = JSON.stringify(row);
    assert.doesNotMatch(everything, new RegExp(FAKE_SSN_DIGITS));
    assert.doesNotMatch(everything, new RegExp(FAKE_SSN));
    assert.doesNotMatch(everything, /Test Person/);
    assert.doesNotMatch(everything, /1 Example Way/);
    assert.equal(row.tin_last4, "3456");
    assert.equal(row.tin_type, "ssn");
    assert.match(String(row.payload_ciphertext), /^[A-Za-z0-9_-]+$/);
    assert.equal(String(row.payload_iv).length, 16);
  });

  test("replace keeps one row, keeps submitted_at, moves updated_at, and uses a new IV", async () => {
    const env = baseEnv();
    await addAccount(env, "Dealer", DEALER);
    const dealer = as(env, DEALER);
    await call(dealer, "PUT", "/api/portal/w9", form());
    const [first] = await storedRows(env);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const replaced = await call(
      dealer,
      "PUT",
      "/api/portal/w9",
      form({ classification: "llc", llcTaxCode: "s", businessName: "Example Rentals LLC", tinType: "ein", tin: FAKE_EIN })
    );
    assert.equal(replaced.status, 200, replaced.text);
    const w9 = replaced.data?.w9 as Record<string, unknown>;
    assert.equal(w9.tinMasked, "**-***1234");
    assert.equal(w9.llcTaxCode, "S");
    assert.equal(w9.businessName, "Example Rentals LLC");
    const rows = await storedRows(env);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].submitted_at, first.submitted_at);
    assert.notEqual(rows[0].updated_at, first.updated_at);
    assert.notEqual(rows[0].payload_iv, first.payload_iv);
    assert.doesNotMatch(JSON.stringify(rows[0]), new RegExp(FAKE_EIN_DIGITS));
  });

  test("validation names fields and never echoes the tax ID", async () => {
    const env = baseEnv();
    await addAccount(env, "Dealer", DEALER);
    const bad = await call(as(env, DEALER), "PUT", "/api/portal/w9", form({ tin: "000-12-345", certify: false, state: "ZZ" }));
    assert.equal(bad.status, 400);
    const fields = bad.data?.fields as Record<string, string>;
    assert.ok(fields.tin);
    assert.ok(fields.certify);
    assert.ok(fields.state);
    assert.doesNotMatch(bad.text, /00012345/);
    assert.equal((await storedRows(env)).length, 0);
    const llc = parseW9Submission(form({ classification: "llc" }));
    assert.equal(llc.ok, false);
    assert.equal(maskTin("ein", "1234"), "**-***1234");
  });

  test("a manager account submits too, and the account id comes from the session", async () => {
    const env = baseEnv();
    const managerAccount = await addAccount(env, "Mia Manager", MANAGER_EMAIL);
    const dealerAccount = await addAccount(env, "Dealer", DEALER);
    await requireDb(env)
      .prepare(`INSERT INTO managers (name, created_by, account_id) VALUES (?, 1, ?)`)
      .bind("Mia Manager", managerAccount)
      .run();
    const session = await call(as(env, MANAGER_EMAIL), "GET", "/api/portal/session");
    assert.equal((session.data?.roles as { manager: boolean }).manager, true);
    const saved = await call(as(env, MANAGER_EMAIL), "PUT", "/api/portal/w9", form({ accountId: dealerAccount }));
    assert.equal(saved.status, 200, saved.text);
    const rows = await storedRows(env);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].account_id), managerAccount);
  });
});

describe("W-9 access", () => {
  test("another account cannot read someone else's W-9", async () => {
    const env = baseEnv();
    const dealerId = await addAccount(env, "Dealer", DEALER);
    await addAccount(env, "Other", "other.owner@example.com");
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());

    const other = as(env, "other.owner@example.com");
    const own = await call(other, "GET", "/api/portal/w9");
    assert.equal(own.status, 200);
    assert.equal(own.data?.w9, null);
    for (const path of [`/api/portal/admin/w9/${dealerId}`, "/api/portal/admin/w9", `/api/portal/w9?accountId=${dealerId}`]) {
      const res = await call(other, "GET", path);
      assert.ok(res.status === 403 || (res.status === 200 && res.data?.w9 === null), `${path} ${res.status}`);
      assert.doesNotMatch(res.text, /Test Person/);
      assert.doesNotMatch(res.text, /3456/);
    }
  });

  test("signed-out requests get 401", async () => {
    const env: PortalEnv = { DB: createMemoryD1(), W9_ENCRYPTION_KEY: newKey() };
    const res = await handlePortal(request("GET", "/api/portal/w9"), env);
    assert.equal(res.status, 401);
    const put = await handlePortal(request("PUT", "/api/portal/w9", { body: form() }), env);
    assert.equal(put.status, 401);
  });

  test("a real session needs the CSRF token to save", async () => {
    const db = createMemoryD1();
    const env: PortalEnv = { DB: db, W9_ENCRYPTION_KEY: newKey() };
    const token = randomToken();
    const csrf = randomToken();
    const now = new Date();
    await insertSession(db, await sha256Hex(token), 1, csrf, new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString());
    const cookie = `${SESSION_COOKIE}=${token}`;
    const wrong = await handlePortal(
      request("PUT", "/api/portal/w9", { body: form(), headers: { cookie, "x-csrf-token": "wrong" } }),
      env
    );
    assert.equal(wrong.status, 403);
    assert.equal(((await wrong.json()) as { reason?: string }).reason, "csrf");
    const right = await handlePortal(
      request("PUT", "/api/portal/w9", { body: form(), headers: { cookie, "x-csrf-token": csrf } }),
      env
    );
    assert.equal(right.status, 200);
  });
});

describe("W-9 key handling fails closed", () => {
  test("missing key: save refused, nothing stored", async () => {
    const env = baseEnv(null);
    await addAccount(env, "Dealer", DEALER);
    const res = await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    assert.equal(res.status, 503);
    assert.equal(res.data?.error, "w9_unconfigured");
    assert.equal((await storedRows(env)).length, 0);
  });

  test("malformed key (wrong length) is treated as missing", async () => {
    assert.equal(await importW9Key(base64UrlEncode(new Uint8Array(16))), null);
    assert.equal(await importW9Key("not a key"), null);
    assert.equal(await importW9Key(""), null);
    assert.ok(await importW9Key(Buffer.from(randomBytes(32)).toString("base64")));
  });

  test("missing key: stored W-9 is not decrypted for the person or admin", async () => {
    const env = baseEnv();
    const dealerId = await addAccount(env, "Dealer", DEALER);
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    const noKey: PortalEnv = { ...env, W9_ENCRYPTION_KEY: undefined };
    const self = await call(as(noKey, DEALER), "GET", "/api/portal/w9");
    assert.equal(self.status, 503);
    assert.doesNotMatch(self.text, /Test Person/);
    const admin = await call(noKey, "GET", `/api/portal/admin/w9/${dealerId}`);
    assert.equal(admin.status, 503);
    assert.doesNotMatch(admin.text, /Test Person|000123456/);
  });

  test("a different key does not open the ciphertext", async () => {
    const env = baseEnv();
    await addAccount(env, "Dealer", DEALER);
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    const rotated: PortalEnv = { ...env, W9_ENCRYPTION_KEY: newKey() };
    const res = await call(as(rotated, DEALER), "GET", "/api/portal/w9");
    assert.equal(res.status, 500);
    assert.equal(res.data?.error, "w9_unreadable");
  });

  test("a ciphertext moved to another account's row does not open", async () => {
    const env = baseEnv();
    await addAccount(env, "Dealer", DEALER);
    const otherId = await addAccount(env, "Other", "other.owner@example.com");
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    await call(as(env, "other.owner@example.com"), "PUT", "/api/portal/w9", form({ legalName: "Other Person" }));
    const db = requireDb(env);
    await db
      .prepare(
        `UPDATE w9_forms SET payload_iv = (SELECT payload_iv FROM w9_forms WHERE account_id != ?),
           payload_ciphertext = (SELECT payload_ciphertext FROM w9_forms WHERE account_id != ?) WHERE account_id = ?`
      )
      .bind(otherId, otherId, otherId)
      .run();
    const res = await call(as(env, "other.owner@example.com"), "GET", "/api/portal/w9");
    assert.equal(res.status, 500);
    assert.doesNotMatch(res.text, /Test Person/);
  });
});

describe("W-9 admin", () => {
  test("admin list shows who has a W-9 on file, last 4 only", async () => {
    const env = baseEnv();
    const dealerId = await addAccount(env, "Dealer", DEALER);
    const otherId = await addAccount(env, "Other", "other.owner@example.com");
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    const list = await call(env, "GET", "/api/portal/admin/w9");
    assert.equal(list.status, 200, list.text);
    assert.equal(list.data?.migrationPending, false);
    const accounts = list.data?.accounts as Array<Record<string, unknown>>;
    const dealer = accounts.find((row) => row.accountId === dealerId);
    const other = accounts.find((row) => row.accountId === otherId);
    assert.equal(dealer?.onFile, true);
    assert.equal(dealer?.tinLast4, "3456");
    assert.equal(other?.onFile, false);
    assert.doesNotMatch(list.text, new RegExp(FAKE_SSN_DIGITS));
    assert.doesNotMatch(list.text, new RegExp(FAKE_SSN));
    assert.doesNotMatch(list.text, /Test Person|1 Example Way|ciphertext|payload/);
  });

  test("admin can open the stored details, full tax ID included", async () => {
    const env = baseEnv();
    const dealerId = await addAccount(env, "Dealer", DEALER);
    const otherId = await addAccount(env, "Other", "other.owner@example.com");
    await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    const res = await call(env, "GET", `/api/portal/admin/w9/${dealerId}`);
    assert.equal(res.status, 200, res.text);
    const w9 = res.data?.w9 as Record<string, unknown>;
    assert.equal(w9.tin, FAKE_SSN_DIGITS);
    assert.equal(w9.tinFormatted, FAKE_SSN);
    assert.equal(w9.legalName, "Test Person");
    assert.equal(w9.accountId, dealerId);
    const none = await call(env, "GET", `/api/portal/admin/w9/${otherId}`);
    assert.equal(none.status, 404);
    const missing = await call(env, "GET", `/api/portal/admin/w9/99999`);
    assert.equal(missing.status, 404);
    const write = await call(env, "PUT", `/api/portal/admin/w9/${dealerId}`, form());
    assert.equal(write.status, 405);
  });

  test("before migration 0015 the routes report migration_pending", async () => {
    const env = baseEnv();
    await addAccount(env, "Dealer", DEALER);
    await requireDb(env).prepare(`DROP TABLE w9_forms`).bind().run();
    const put = await call(as(env, DEALER), "PUT", "/api/portal/w9", form());
    assert.equal(put.status, 409);
    assert.equal(put.data?.reason, "migration_pending");
    const list = await call(env, "GET", "/api/portal/admin/w9");
    assert.equal(list.status, 200);
    assert.equal(list.data?.migrationPending, true);
  });
});

describe("W-9 browser code", () => {
  test("pages never import the key, storage, or route modules", () => {
    for (const path of ["components/portal/w9-section.tsx", "components/portal/w9-gate-banner.tsx", "app/admin/w9/w9-admin.tsx"]) {
      const text = readFileSync(path, "utf8");
      assert.doesNotMatch(text, /w9-crypto|w9-store|w9-routes|W9_ENCRYPTION_KEY/, path);
    }
    for (const path of ["lib/portal/w9.ts", "lib/portal/w9-crypto.ts", "lib/portal/w9-store.ts", "lib/portal/w9-routes.ts"]) {
      assert.doesNotMatch(readFileSync(path, "utf8"), /console\./, path);
    }
  });
});
