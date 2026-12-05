/**
 * Google Drive REST adapter (FE-48): token refresh, the single 401 retry, the app-created folder,
 * and the one-time device consent flow. All against FakeDrive or hand-made token responses.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { DRIVE_SCOPE, DriveClient, DriveError, driveConfigFromEnv, pollDeviceToken, requestDeviceCode } from "../../lib/portal/drive";
import { DRIVE_TEST_ENV, FakeDrive } from "./fake-drive";

const CONFIG = { clientId: DRIVE_TEST_ENV.GOOGLE_DRIVE_CLIENT_ID, clientSecret: "secret-test", refreshToken: "refresh-test" };
const BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);

describe("config", () => {
  test("needs all three secrets; the folder id is optional", () => {
    assert.equal(driveConfigFromEnv({}), null);
    assert.equal(driveConfigFromEnv({ ...DRIVE_TEST_ENV, GOOGLE_DRIVE_CLIENT_SECRET: "" }), null);
    assert.deepEqual(driveConfigFromEnv(DRIVE_TEST_ENV), { ...CONFIG, folderId: undefined });
    assert.equal(driveConfigFromEnv({ ...DRIVE_TEST_ENV, GOOGLE_DRIVE_RECEIPTS_FOLDER_ID: " f1 " })?.folderId, "f1");
  });
});

describe("token refresh", () => {
  test("one refresh serves many calls until it nears expiry, then refreshes again", async () => {
    const fake = new FakeDrive();
    let clock = 1_000_000;
    const client = new DriveClient(CONFIG, fake.fetch, () => clock);
    await client.ensureFolder(false);
    await client.ensureFolder(false);
    assert.equal(fake.tokensIssued, 1);
    clock += 3599 * 1000 - 59 * 1000; // inside the last minute of the token's life
    await client.ensureFolder(false);
    assert.equal(fake.tokensIssued, 2);
  });

  test("a 401 (token revoked or expired early) refreshes once and retries", async () => {
    const fake = new FakeDrive();
    const client = new DriveClient(CONFIG, fake.fetch);
    await client.ensureFolder(false);
    fake.expireAllTokens();
    assert.equal(await client.findByKey("receipts/x"), null);
    assert.equal(fake.tokensIssued, 2);
    assert.deepEqual(fake.calls, ["token", "find_folder", "find_folder", "token", "find_folder"], "401, refresh, one retry");
  });

  test("a refused refresh token is a DriveError that never carries the secret", async () => {
    const fake = new FakeDrive();
    const client = new DriveClient({ ...CONFIG, refreshToken: "wrong-refresh" }, fake.fetch);
    await assert.rejects(
      () => client.ensureFolder(false),
      (error: unknown) => {
        assert.ok(error instanceof DriveError);
        assert.equal(error.step, "token");
        assert.equal(error.status, 400);
        assert.ok(!error.message.includes("wrong-refresh") && !error.message.includes("secret-test"));
        return true;
      }
    );
  });

  test("the refresh request is the standard refresh_token grant and sends nothing else", async () => {
    const seen: string[] = [];
    const fake = new FakeDrive();
    const client = new DriveClient(CONFIG, async (url, init) => {
      if (url.includes("oauth2")) seen.push(String(init?.body));
      return fake.fetch(url, init);
    });
    await client.ensureFolder(false);
    const form = new URLSearchParams(seen[0]);
    assert.deepEqual([...form.keys()].sort(), ["client_id", "client_secret", "grant_type", "refresh_token"]);
    assert.equal(form.get("grant_type"), "refresh_token");
  });
});

describe("files", () => {
  test("a read never creates the folder; the first upload does; a fixed folder id is used as is", async () => {
    const fake = new FakeDrive();
    const client = new DriveClient(CONFIG, fake.fetch);
    assert.equal(await client.findByKey("receipts/a"), null);
    assert.deepEqual(fake.writes(), []);
    const made = await client.upload("receipts/a", BYTES, "application/pdf");
    assert.equal(made.size, BYTES.byteLength);
    assert.equal(fake.calls.filter((c) => c === "create_folder").length, 1);
    assert.equal((await client.findByKey("receipts/a"))?.id, made.id);
    const fixed = new DriveClient({ ...CONFIG, folderId: "folder-fixed-0001" }, fake.fetch);
    await fixed.upload("receipts/b", BYTES, "application/pdf");
    assert.equal(fake.calls.filter((c) => c === "create_folder").length, 1, "no second folder");
    assert.deepEqual([...fake.files.values()].find((f) => f.appProperties.objectKey === "receipts/b")?.parents, ["folder-fixed-0001"]);
  });

  test("download streams bytes; 404 is null; delete of a missing file is fine; no sharing call exists", async () => {
    const fake = new FakeDrive();
    const client = new DriveClient(CONFIG, fake.fetch);
    const made = await client.upload("receipts/a", BYTES, "application/pdf");
    const res = await client.download(made.id);
    assert.deepEqual(new Uint8Array(await (res as Response).arrayBuffer()), BYTES);
    assert.equal(await client.download("file-does-not-exist"), null);
    assert.equal(await client.getMeta("file-does-not-exist"), null);
    await client.delete(made.id);
    await client.delete(made.id);
    assert.ok(!Object.getOwnPropertyNames(DriveClient.prototype).some((n) => /share|permission/i.test(n)));
  });

  test("a Drive 500 is a DriveError with the step name", async () => {
    const fake = new FakeDrive();
    const client = new DriveClient(CONFIG, fake.fetch);
    fake.fail.set("upload", "once");
    await assert.rejects(() => client.upload("receipts/a", BYTES, "application/pdf"), (e: unknown) => e instanceof DriveError && e.step === "upload" && e.status === 500);
  });
});

describe("one-time device consent", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  test("asks for drive.file only, waits through pending and slow_down, returns the refresh token", async () => {
    const posts: URLSearchParams[] = [];
    const answers = [json({ error: "authorization_pending" }, 428), json({ error: "slow_down" }, 403), json({ access_token: "a", refresh_token: "r-new", scope: DRIVE_SCOPE })];
    const fetchFn = async (url: string, init?: RequestInit) => {
      posts.push(new URLSearchParams(String(init?.body)));
      if (url.endsWith("/device/code")) return json({ device_code: "dev-1", user_code: "ABCD-EFGH", verification_url: "https://www.google.com/device", interval: 5, expires_in: 1800 });
      return answers.shift() as Response;
    };
    const code = await requestDeviceCode(CONFIG.clientId, fetchFn);
    assert.equal(posts[0].get("scope"), DRIVE_SCOPE);
    assert.equal(code.userCode, "ABCD-EFGH");
    const waits: number[] = [];
    const token = await pollDeviceToken(CONFIG, code, fetchFn, async (ms) => void waits.push(ms), () => 0);
    assert.equal(token, "r-new");
    assert.deepEqual(waits, [5000, 5000, 10000], "slow_down adds 5 seconds");
    assert.equal(posts[1].get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  });

  test("Deny, expiry, or a wider Drive scope all fail", async () => {
    const code = { deviceCode: "d", userCode: "U", verificationUrl: "https://www.google.com/device", interval: 1, expiresIn: 60 };
    const noSleep = async () => undefined;
    await assert.rejects(() => pollDeviceToken(CONFIG, code, async () => json({ error: "access_denied" }, 403), noSleep, () => 0), /access_denied/);
    let t = 0;
    await assert.rejects(() => pollDeviceToken(CONFIG, code, async () => json({ error: "authorization_pending" }, 428), async () => void (t += 30_000), () => t), /expired_token/);
    await assert.rejects(
      () => pollDeviceToken(CONFIG, code, async () => json({ refresh_token: "r", scope: `${DRIVE_SCOPE} https://www.googleapis.com/auth/drive` }), noSleep, () => 0),
      /wider Drive scope/
    );
    await assert.rejects(() => pollDeviceToken(CONFIG, code, async () => json({ refresh_token: "r", scope: "email" }), noSleep, () => 0), /drive.file not granted/);
  });
});
