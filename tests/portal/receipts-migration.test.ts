/**
 * R2 -> Drive copy/verify script (FE-46): planning, checksums, dry-run safety, the CLI guards, and
 * the two real clients against a fake fetch. Nothing here touches R2, Drive or the network.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { promisify } from "node:util";

import {
  formatReport,
  parseInventory,
  runCopy,
  type CopySource,
  type CopyTarget,
  type InventoryRow,
  type SourceObject,
  type TargetObject,
} from "../../lib/portal/receipts-migration";
import { main, type CliDeps } from "../../scripts/receipts-copy-to-drive";
import { driveTarget, r2Source, signV4 } from "../../scripts/receipts-clients";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);

class FakeSource implements CopySource {
  reads: string[] = [];
  constructor(readonly files: Map<string, Uint8Array>) {}
  async list(): Promise<SourceObject[]> {
    return [...this.files].map(([key, bytes]) => ({ key, size: bytes.byteLength }));
  }
  async read(key: string) {
    this.reads.push(key);
    const bytes = this.files.get(key);
    if (!bytes) throw new Error(`no ${key}`);
    return bytes;
  }
}

class FakeTarget implements CopyTarget {
  writes: string[] = [];
  constructor(readonly files = new Map<string, { bytes: Uint8Array; checksum?: boolean }>()) {}
  async list(): Promise<TargetObject[]> {
    return [...this.files].map(([key, f]) => ({ key, size: f.bytes.byteLength, sha256: f.checksum === false ? undefined : sha(f.bytes) }));
  }
  async write(key: string, bytes: Uint8Array) {
    this.writes.push(key);
    this.files.set(key, { bytes: bytes.slice() });
  }
}

function world(n = 3) {
  const files = new Map<string, Uint8Array>();
  const inventory: InventoryRow[] = [];
  for (let i = 0; i < n; i += 1) {
    const bytes = enc(`%PDF-1.4 receipt number ${i}`);
    const key = `receipts/00000000-0000-4000-8000-00000000000${i}`;
    files.set(key, bytes);
    inventory.push({ key, sizeBytes: bytes.byteLength, sha256: sha(bytes), contentType: "application/pdf" });
  }
  return { files, inventory, source: new FakeSource(files) };
}

describe("dry run (the default)", () => {
  test("lists, plans and checks counts and sha256 without writing anything", async () => {
    const w = world(3);
    const target = new FakeTarget();
    const report = await runCopy(w.inventory, w.source, { target });
    assert.equal(report.mode, "dry-run");
    assert.deepEqual(report.counts, { inventory: 3, source: 3, target: 0, toCopy: 3, copied: 0, alreadyThere: 0 });
    assert.equal(report.hashed.source, 3);
    assert.equal(report.ok, true);
    assert.deepEqual(target.writes, []);
    assert.equal(target.files.size, 0);
    assert.match(formatReport(report), /DRY-RUN \(no writes made\)/);
  });

  test("skips keys already in Drive and counts them", async () => {
    const w = world(3);
    const [first] = [...w.files];
    const target = new FakeTarget(new Map([[first[0], { bytes: first[1] }]]));
    const report = await runCopy(w.inventory, w.source, { target });
    assert.equal(report.counts.alreadyThere, 1);
    assert.equal(report.counts.toCopy, 2);
    assert.equal(report.ok, true);
  });

  test("works with no Drive configured and says so", async () => {
    const w = world(2);
    const report = await runCopy(w.inventory, w.source, { target: null });
    assert.equal(report.counts.target, null);
    assert.equal(report.counts.toCopy, 2);
    assert.match(formatReport(report), /not configured, assuming none/);
  });

  test("--no-hash reads nothing from the source", async () => {
    const w = world(3);
    const report = await runCopy(w.inventory, w.source, { target: new FakeTarget(), hash: false });
    assert.equal(report.hashed.skipped, true);
    assert.deepEqual(w.source.reads, []);
  });

  test("reports every kind of problem and is not ok", async () => {
    const w = world(4);
    const [k0, k1, k2] = w.inventory.map((r) => r.key);
    w.files.delete(k0); // in D1, missing in R2
    w.files.set(k1, enc("tampered bytes!!!!!!!")); // wrong size and hash
    w.files.set("receipts/ffffffff-0000-4000-8000-000000000000", enc("x")); // in R2, not in D1
    w.files.set("_meta/receipts-usage.json", enc("{}")); // ignored
    const target = new FakeTarget(
      new Map([
        [k2, { bytes: enc("wrong") }], // in Drive with the wrong content
        ["receipts/eeeeeeee-0000-4000-8000-000000000000", { bytes: enc("y") }], // in Drive, not in D1
      ])
    );
    const kinds = (await runCopy(w.inventory, w.source, { target })).problems.map((p) => `${p.kind} ${p.key}`);
    assert.ok(kinds.includes(`missing_in_source ${k0}`));
    assert.ok(kinds.includes(`source_size_mismatch ${k1}`));
    assert.ok(kinds.includes(`source_sha256_mismatch ${k1}`));
    assert.ok(kinds.includes("orphan_in_source receipts/ffffffff-0000-4000-8000-000000000000"));
    assert.ok(kinds.includes(`target_mismatch ${k2}`));
    assert.ok(kinds.includes("target_orphan receipts/eeeeeeee-0000-4000-8000-000000000000"));
    assert.ok(!kinds.some((k) => k.includes("_meta")));
    assert.equal((await runCopy(w.inventory, w.source, { target })).ok, false);
  });

  test("Drive files with no checksum are listed as size-only", async () => {
    const w = world(1);
    const [row] = w.inventory;
    const target = new FakeTarget(new Map([[row.key, { bytes: w.files.get(row.key)!, checksum: false }]]));
    const report = await runCopy(w.inventory, w.source, { target });
    assert.deepEqual(report.targetUnverified, [row.key]);
    assert.equal(report.ok, true);
  });
});

describe("execute (fakes only; the real script is never run against Drive here)", () => {
  test("copies what is missing, verifies the result, and refuses to copy a file that does not match its record", async () => {
    const w = world(3);
    const [k0, k1] = w.inventory.map((r) => r.key);
    w.files.set(k1, enc("changed after upload"));
    const target = new FakeTarget();
    const report = await runCopy(w.inventory, w.source, { target, execute: true });
    assert.equal(report.counts.copied, 2);
    assert.ok(target.writes.includes(k0));
    assert.ok(!target.writes.includes(k1), "mismatched source is never copied");
    assert.equal(report.ok, false);
  });

  test("a clean run copies everything, then a second run finds nothing to do", async () => {
    const w = world(3);
    const target = new FakeTarget();
    const first = await runCopy(w.inventory, w.source, { target, execute: true });
    assert.equal(first.ok, true);
    assert.equal(first.counts.copied, 3);
    assert.equal(target.files.size, 3);
    const second = await runCopy(w.inventory, w.source, { target, execute: true });
    assert.equal(second.counts.copied, 0);
    assert.equal(second.counts.alreadyThere, 3);
    assert.equal(second.ok, true);
  });

  test("execute without a target is an error", async () => {
    const w = world(1);
    await assert.rejects(() => runCopy(w.inventory, w.source, { target: null, execute: true }), /needs a configured target/);
  });
});

describe("inventory parsing", () => {
  const row = { r2_key: "receipts/abc-0000", size_bytes: 3, sha256: "a".repeat(64), content_type: "image/png" };
  test("reads wrangler --json output and plain rows; rejects bad rows", () => {
    assert.equal(parseInventory([{ results: [row], success: true, meta: {} }])[0].sizeBytes, 3);
    assert.equal(parseInventory([row])[0].key, "receipts/abc-0000");
    assert.throws(() => parseInventory([{ ...row, sha256: "short" }]), /row 0/);
    assert.throws(() => parseInventory({ nope: 1 }), /list of rows/);
  });
});

describe("command line", () => {
  function setup(overrides: Partial<CliDeps> = {}) {
    const w = world(2);
    const out: string[] = [];
    const fake = new FakeTarget();
    const inventoryJson = JSON.stringify([
      { results: w.inventory.map((r) => ({ r2_key: r.key, size_bytes: r.sizeBytes, sha256: r.sha256, content_type: r.contentType })) },
    ]);
    const d: CliDeps = { readFile: async () => inventoryJson, source: () => w.source, target: () => fake, log: (l) => void out.push(l), ...overrides };
    return { d, out, fake };
  }

  test("default run is a dry run: exit 0, no Drive writes", async () => {
    const { d, out, fake } = setup();
    assert.equal(await main(["--inventory", "inv.json"], {}, d), 0);
    assert.deepEqual(fake.writes, []);
    assert.match(out.join("\n"), /DRY-RUN/);
  });

  test("--execute alone refuses; it needs RECEIPTS_COPY_CONFIRM=yes and Drive config", async () => {
    const { d, out, fake } = setup();
    assert.equal(await main(["--inventory", "inv.json", "--execute"], {}, d), 2);
    assert.match(out.join("\n"), /RECEIPTS_COPY_CONFIRM=yes/);
    assert.deepEqual(fake.writes, []);
    const noDrive = setup({ target: () => null });
    assert.equal(await main(["--inventory", "inv.json", "--execute"], { RECEIPTS_COPY_CONFIRM: "yes" }, noDrive.d), 2);
    assert.match(noDrive.out.join("\n"), /Drive is not configured/);
  });

  test("missing inventory, unknown flag, missing R2 config and unreadable inventory exit 2", async () => {
    assert.equal(await main([], {}, setup().d), 2);
    assert.equal(await main(["--inventory", "i.json", "--wat"], {}, setup().d), 2);
    assert.equal(await main(["--inventory", "i.json"], {}, setup({ source: () => null }).d), 2);
    assert.equal(await main(["--inventory", "i.json"], {}, setup({ readFile: async () => "not json" }).d), 2);
  });

  test("problems give exit 1", async () => {
    assert.equal(await main(["--inventory", "i.json"], {}, setup({ source: () => new FakeSource(new Map()) }).d), 1);
  });

  test("the real script, with no credentials in the environment, exits 2 and touches nothing", async () => {
    const run = promisify(execFile);
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } as unknown as NodeJS.ProcessEnv;
    const result = await run(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "scripts/receipts-copy-to-drive.ts", "--inventory", "/nonexistent.json"], { env }).then(
      () => ({ code: 0, out: "" }),
      (e: { code: number; stdout: string }) => ({ code: e.code, out: e.stdout })
    );
    assert.equal(result.code, 2);
    assert.match(result.out, /Missing R2 read config/);
  });
});

describe("clients", () => {
  test("SigV4 matches the published AWS test vector (get-vanilla)", () => {
    const out = signV4({
      method: "GET", host: "example.amazonaws.com", path: "/", query: {},
      accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1", service: "service", amzDate: "20150830T123600Z",
    });
    assert.equal(
      out.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
    );
  });

  test("R2 source lists across pages and reads with signed GETs only", async () => {
    const calls: { url: string; method?: string; auth?: string }[] = [];
    const page = (keys: [string, number][], next?: string) =>
      `<ListBucketResult><IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${keys.map(([k, s]) => `<Contents><Key>${k}</Key><Size>${s}</Size></Contents>`).join("")}</ListBucketResult>`;
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, auth: (init?.headers as Record<string, string>).authorization });
      if (url.includes("list-type=2")) {
        return new Response(url.includes("continuation-token") ? page([["receipts/b", 2]]) : page([["receipts/a", 1]], "tok"));
      }
      return new Response(new Uint8Array([1, 2, 3]));
    };
    const source = r2Source({ accountId: "acct", accessKeyId: "AK", secretAccessKey: "SK", bucket: "panamerica-receipts" }, fetchFn, () => new Date("2026-12-06T00:00:00Z"));
    assert.deepEqual(await source.list(), [{ key: "receipts/a", size: 1 }, { key: "receipts/b", size: 2 }]);
    assert.deepEqual([...(await source.read("receipts/a"))], [1, 2, 3]);
    assert.ok(calls.every((c) => (c.method ?? "GET") === "GET" && c.auth?.startsWith("AWS4-HMAC-SHA256 Credential=AK/20261206/auto/s3/")));
    assert.ok(calls[0].url.startsWith("https://acct.r2.cloudflarestorage.com/panamerica-receipts?"));
    assert.ok(calls[2].url.endsWith("/panamerica-receipts/receipts/a"));
  });

  test("Drive target lists with checksums and writes a multipart file named by the neutral key", async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body });
      if (url.includes("oauth2.googleapis.com")) return new Response(JSON.stringify({ access_token: "ya29.fake" }));
      if (url.includes("/upload/")) return new Response(JSON.stringify({ id: "f1" }));
      return new Response(JSON.stringify({ files: [{ name: "receipts/a", size: "5", sha256Checksum: "AB".repeat(32) }] }));
    };
    const target = driveTarget({ clientId: "c", clientSecret: "s", refreshToken: "r", folderId: "FOLDER" }, fetchFn);
    assert.deepEqual(await target.list(), [{ key: "receipts/a", size: 5, sha256: "ab".repeat(32) }]);
    await target.write("receipts/b", enc("%PDF-1"), "application/pdf");
    const upload = calls.find((c) => c.url.includes("/upload/"))!;
    const text = Buffer.from(upload.body as Buffer).toString("utf8");
    assert.equal(upload.method, "POST");
    assert.match(text, /"name":"receipts\/b"/);
    assert.match(text, /"parents":\["FOLDER"\]/);
    assert.match(text, /%PDF-1/);
    assert.ok(calls[1].url.includes("%27FOLDER%27+in+parents") || calls[1].url.includes("'FOLDER'"));
  });
});
