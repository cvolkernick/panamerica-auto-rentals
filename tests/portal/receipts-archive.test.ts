/**
 * Nightly 90-day receipt archive, R2 -> Google Drive (FE-48). R2 is an in-memory fake, Drive is
 * FakeDrive (tests/portal/fake-drive.ts) behind an injected fetch, D1 is the in-memory SQLite with
 * every migration. File bytes are tiny hand-made headers, never real receipts.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";

import type { PortalD1 } from "../../lib/portal/d1";
import { DriveClient } from "../../lib/portal/drive";
import { archiveCutoff, runArchive, type ArchiveR2 } from "../../lib/portal/receipts-archive";
import { archiveFromEnv } from "../../workers/receipts-archive/index";
import { DRIVE_TEST_ENV, FakeDrive } from "./fake-drive";
import { createMemoryD1 } from "./memory-d1";

const NOW = new Date("2026-12-05T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs).toISOString();
const PDF = (n = 0) => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, n]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

class FakeR2 implements ArchiveR2 {
  objects = new Map<string, Uint8Array>();
  failGet = false;
  failDelete = false;
  constructor(private readonly trace: string[]) {}
  async get(key: string) {
    this.trace.push("r2:get");
    if (this.failGet) throw new Error("r2 get down");
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer } : null;
  }
  async delete(key: string) {
    this.trace.push("r2:delete");
    if (this.failDelete) throw new Error("r2 delete down");
    this.objects.delete(key);
  }
}

/** Wraps D1 to trace the two archive writes and optionally fail the record step. */
function traced(db: PortalD1, trace: string[], opts: { failRecord?: () => boolean } = {}): PortalD1 {
  return {
    prepare(query: string) {
      const inner = db.prepare(query);
      const isRecord = /SET storage_backend = 'drive'/.test(query);
      const isDeleted = /SET r2_deleted_at/.test(query);
      const wrap = (p: ReturnType<PortalD1["prepare"]>): ReturnType<PortalD1["prepare"]> => ({
        bind: (...values: unknown[]) => wrap(p.bind(...values)),
        all: <T,>() => p.all<T>(),
        first: <T,>() => p.first<T>(),
        run: async () => {
          if (isRecord) {
            trace.push("d1:record");
            if (opts.failRecord?.()) throw new Error("injected d1 failure");
          }
          if (isDeleted) trace.push("d1:r2_deleted");
          return p.run();
        },
      });
      return wrap(inner);
    },
  };
}

async function setup(options: { skip?: string[]; failRecord?: () => boolean } = {}) {
  const raw = createMemoryD1({ skip: options.skip });
  const trace: string[] = [];
  const db = traced(raw, trace, { failRecord: options.failRecord });
  await raw.prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Admin Test', 'admin.test@example.com', 1)`).run();
  const r2 = new FakeR2(trace);
  const fake = new FakeDrive();
  const tracingFetch = async (input: string, init?: RequestInit) => {
    const before = fake.calls.length;
    const res = await fake.fetch(input, init);
    for (const op of fake.calls.slice(before)) trace.push(`drive:${op}`);
    return res;
  };
  const drive = new DriveClient({ clientId: DRIVE_TEST_ENV.GOOGLE_DRIVE_CLIENT_ID, clientSecret: "secret-test", refreshToken: "refresh-test" }, tracingFetch);
  let n = 0;
  const addFile = async (createdAt: string, bytes = PDF(++n)) => {
    const key = `receipts/${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
    r2.objects.set(key, bytes);
    const res = await raw
      .prepare(`INSERT INTO expense_files (created_at, r2_key, name, content_type, size_bytes, sha256, uploaded_by) VALUES (?, ?, ?, 'application/pdf', ?, ?, 1)`)
      .bind(createdAt, key, `receipt-${n}.pdf`, bytes.byteLength, sha(bytes))
      .run();
    return { id: Number(res.meta.last_row_id), key, bytes };
  };
  const row = (id: number) =>
    raw
      .prepare(`SELECT storage_backend, drive_file_id, archived_at, r2_deleted_at FROM expense_files WHERE id = ?`)
      .bind(id)
      .first<{ storage_backend: string; drive_file_id: string | null; archived_at: string | null; r2_deleted_at: string | null }>();
  const runs = () => raw.prepare(`SELECT * FROM receipt_archive_runs ORDER BY id`).all<Record<string, unknown>>().then((r) => r.results);
  const logs: Record<string, unknown>[] = [];
  const run = (extra: { dryRun?: boolean; maxFiles?: number; now?: Date } = {}) =>
    runArchive({ db, r2, drive, now: NOW, log: (line) => logs.push(JSON.parse(line)), ...extra });
  return { raw, db, r2, fake, drive, trace, addFile, row, runs, run, logs };
}

describe("age cutoff", () => {
  test("89 days stays, exactly 90 days stays, 91 days is archived", async () => {
    const s = await setup();
    const d89 = await s.addFile(ago(89));
    const d90 = await s.addFile(ago(90));
    const d91 = await s.addFile(ago(91));
    const just = await s.addFile(ago(90, 1));
    assert.equal(archiveCutoff(NOW), ago(90));
    const result = await s.run();
    assert.equal(result.candidates, 2);
    assert.deepEqual(result.files.map((f) => f.fileId).sort(), [d91.id, just.id].sort());
    assert.equal((await s.row(d89.id))?.storage_backend, "r2");
    assert.equal((await s.row(d90.id))?.storage_backend, "r2");
    assert.equal((await s.row(d91.id))?.storage_backend, "drive");
    assert.ok(s.r2.objects.has(d89.key) && s.r2.objects.has(d90.key));
    assert.ok(!s.r2.objects.has(d91.key));
  });
});

describe("one file, in order", () => {
  test("copy, verify, record, then delete from R2; the row points at the verified Drive copy", async () => {
    const s = await setup();
    const file = await s.addFile(ago(120));
    const result = await s.run();
    assert.equal(result.status, "ok");
    assert.equal(result.archived, 1);
    assert.equal(result.failed, 0);
    const order = s.trace.filter((t) => ["r2:get", "drive:upload", "drive:get_meta", "d1:record", "r2:delete", "d1:r2_deleted"].includes(t));
    assert.deepEqual(order, ["r2:get", "drive:upload", "drive:get_meta", "d1:record", "r2:delete", "d1:r2_deleted"]);
    const row = await s.row(file.id);
    assert.equal(row?.storage_backend, "drive");
    const copy = s.fake.files.get(String(row?.drive_file_id));
    assert.ok(copy, "drive_file_id is the real Drive file");
    assert.deepEqual([...(copy.bytes as Uint8Array)], [...file.bytes]);
    assert.equal(copy.appProperties.objectKey, file.key, "neutral key kept");
    assert.ok(!copy.name.includes("receipt-"), "the person's file name never goes to Drive");
    assert.ok(row?.archived_at && row?.r2_deleted_at);
    assert.equal(s.r2.objects.size, 0);
    const [record] = await s.runs();
    assert.equal(record.status, "ok");
    assert.equal(record.archived, 1);
    assert.equal(record.failed, 0);
    assert.ok(record.finished_at);
  });

  test("the app creates its own Drive folder once and reuses it", async () => {
    const s = await setup();
    await s.addFile(ago(100));
    await s.addFile(ago(100));
    await s.run();
    assert.equal(s.fake.calls.filter((c) => c === "create_folder").length, 1);
    const folders = [...s.fake.files.values()].filter((f) => f.mimeType.endsWith("folder"));
    assert.equal(folders.length, 1);
    assert.equal([...s.fake.files.values()].filter((f) => f.parents.includes(folders[0].id)).length, 2);
  });

  test("when Drive gives no checksum, the copy is downloaded and hashed before it counts", async () => {
    const s = await setup();
    s.fake.omitSha = true;
    const file = await s.addFile(ago(100));
    const result = await s.run();
    assert.equal(result.archived, 1);
    assert.ok(s.fake.calls.includes("download"));
    assert.equal((await s.row(file.id))?.storage_backend, "drive");
  });
});

describe("a failure at any step leaves the file on R2", () => {
  async function expectLeftOnR2(s: Awaited<ReturnType<typeof setup>>, file: { id: number; key: string }, step: string) {
    const result = await s.run();
    assert.equal(result.failed, 1, `failed count for ${step}`);
    assert.equal(result.archived, 0);
    assert.equal(result.status, "partial");
    assert.deepEqual(
      result.files.map((f) => [f.outcome, f.step]),
      [["failed", step]]
    );
    assert.ok(s.r2.objects.has(file.key), "still on R2");
    assert.ok(!s.trace.includes("r2:delete"), "R2 delete never called");
    const row = await s.row(file.id);
    assert.equal(row?.storage_backend, "r2");
    assert.equal(row?.drive_file_id, null);
    const [record] = await s.runs();
    assert.equal(record.failed, 1);
    assert.equal(record.status, "partial");
    const line = s.logs.find((l) => l.event === "file_failed");
    assert.ok(line, "structured failure line");
    assert.equal(line.step, step);
    assert.equal(line.fileId, file.id);
    assert.equal(line.leftOn, "r2");
    return result;
  }

  test("r2_get: R2 read fails", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.r2.failGet = true;
    await expectLeftOnR2(s, file, "r2_get");
  });

  test("r2_get: the R2 object is missing (row kept, nothing invented)", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.r2.objects.delete(file.key);
    const result = await s.run();
    assert.equal(result.files[0].step, "r2_get");
    assert.equal(result.files[0].reason, "r2_object_missing");
    assert.equal((await s.row(file.id))?.storage_backend, "r2");
    assert.equal(s.fake.calls.filter((c) => c === "upload").length, 0);
  });

  test("verify_source: R2 bytes do not match the row's sha256", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.r2.objects.set(file.key, PDF(250));
    await expectLeftOnR2(s, file, "verify_source");
    assert.equal(s.fake.calls.filter((c) => c === "upload").length, 0, "nothing uploaded");
  });

  test("drive_find: Drive lookup fails", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.fake.fail.set("find_folder", "always");
    await expectLeftOnR2(s, file, "drive_find");
  });

  test("drive_upload: Drive upload fails", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.fake.fail.set("upload", "always");
    await expectLeftOnR2(s, file, "drive_upload");
  });

  test("drive_find: the token refresh fails (no secret in the log)", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.fake.fail.set("token", "always");
    const result = await expectLeftOnR2(s, file, "drive_find");
    assert.match(String(result.files[0].reason), /token/);
    assert.ok(!JSON.stringify(s.logs).includes("secret-test") && !JSON.stringify(s.logs).includes("refresh-test"));
  });

  test("verify_copy: Drive's checksum does not match; the bad copy is removed from Drive", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.fake.corruptSha = "0".repeat(64);
    await expectLeftOnR2(s, file, "verify_copy");
    assert.equal([...s.fake.files.values()].filter((f) => f.appProperties.objectKey).length, 0, "no bad copy left on Drive");
  });

  test("verify_copy: Drive metadata read fails", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.fake.fail.set("get_meta", "always");
    await expectLeftOnR2(s, file, "verify_copy");
  });

  test("record: the D1 update fails", async () => {
    const s = await setup({ failRecord: () => true });
    const file = await s.addFile(ago(100));
    await expectLeftOnR2(s, file, "record");
  });

  test("record: the row is no longer on r2 (changed underneath) -> not counted, R2 kept", async () => {
    const s = await setup({ failRecord: () => false });
    const file = await s.addFile(ago(100));
    // Simulate another writer: flip the row to drive between selection and record by failing via changes = 0.
    const db = s.db;
    const original = db.prepare.bind(db);
    (db as { prepare: PortalD1["prepare"] }).prepare = (query: string) =>
      /SET storage_backend = 'drive'/.test(query) ? original(query.replace("storage_backend = 'r2'", "storage_backend = 'nope'")) : original(query);
    await expectLeftOnR2(s, file, "record");
  });

  test("r2_delete: R2 delete fails -> recorded on Drive, R2 kept, next run cleans it up after re-checking Drive", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.r2.failDelete = true;
    const first = await s.run();
    assert.equal(first.archived, 1);
    assert.equal(first.failed, 1);
    assert.equal(first.files[0].step, "r2_delete");
    assert.ok(s.r2.objects.has(file.key), "still on R2");
    const row = await s.row(file.id);
    assert.equal(row?.storage_backend, "drive");
    assert.equal(row?.r2_deleted_at, null);
    assert.equal((await s.runs())[0].failed, 1);

    s.r2.failDelete = false;
    const second = await s.run();
    assert.equal(second.r2Cleaned, 1);
    assert.equal(second.failed, 0);
    assert.ok(!s.r2.objects.has(file.key));
    assert.ok((await s.row(file.id))?.r2_deleted_at);
    assert.equal(s.fake.calls.filter((c) => c === "upload").length, 1, "never uploaded twice");
  });

  test("cleanup refuses to delete from R2 when the Drive copy is gone", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    s.r2.failDelete = true;
    await s.run();
    s.r2.failDelete = false;
    for (const [id, f] of s.fake.files) if (f.appProperties.objectKey) s.fake.files.delete(id);
    const second = await s.run();
    assert.equal(second.r2Cleaned, 0);
    assert.equal(second.files[0].step, "cleanup_verify");
    assert.ok(s.r2.objects.has(file.key), "R2 copy kept because Drive no longer has it");
  });

  test("one bad file does not stop the others", async () => {
    const s = await setup();
    const bad = await s.addFile(ago(100));
    const good = await s.addFile(ago(100));
    s.r2.objects.set(bad.key, PDF(251));
    const result = await s.run();
    assert.equal(result.archived, 1);
    assert.equal(result.failed, 1);
    assert.equal((await s.row(good.id))?.storage_backend, "drive");
    assert.equal((await s.row(bad.id))?.storage_backend, "r2");
  });
});

describe("re-runs", () => {
  test("a second run finds nothing to do and writes nothing to Drive", async () => {
    const s = await setup();
    await s.addFile(ago(100));
    await s.addFile(ago(200));
    assert.equal((await s.run()).archived, 2);
    const writes = s.fake.writes().length;
    const again = await s.run();
    assert.equal(again.candidates, 0);
    assert.equal(again.archived, 0);
    assert.equal(again.failed, 0);
    assert.equal(s.fake.writes().length, writes);
    assert.equal((await s.runs()).length, 2);
  });

  test("interrupted after the upload (record failed): the re-run reuses the Drive copy, no duplicate", async () => {
    let failOnce = true;
    const s = await setup({
      failRecord: () => {
        const f = failOnce;
        failOnce = false;
        return f;
      },
    });
    const file = await s.addFile(ago(100));
    assert.equal((await s.run()).failed, 1);
    const second = await s.run();
    assert.equal(second.archived, 1);
    assert.equal(second.files[0].reusedDriveCopy, true);
    assert.equal(s.fake.calls.filter((c) => c === "upload").length, 1);
    assert.equal([...s.fake.files.values()].filter((f) => f.appProperties.objectKey === file.key).length, 1);
    assert.equal((await s.row(file.id))?.storage_backend, "drive");
  });

  test("a stale bad Drive copy from an earlier run is replaced, not reused", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    const client = s.drive;
    await client.upload(file.key, PDF(252), "application/pdf");
    const result = await s.run();
    assert.equal(result.archived, 1);
    assert.equal(result.files[0].reusedDriveCopy, false);
    const copies = [...s.fake.files.values()].filter((f) => f.appProperties.objectKey === file.key);
    assert.equal(copies.length, 1);
    assert.deepEqual([...(copies[0].bytes as Uint8Array)], [...file.bytes]);
  });

  test("maxFiles caps one run; the rest go next night", async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) await s.addFile(ago(100 + i));
    const first = await s.run({ maxFiles: 3 });
    assert.equal(first.archived, 3);
    const second = await s.run({ maxFiles: 3 });
    assert.equal(second.archived, 2);
  });
});

describe("dry run", () => {
  test("reads only: no Drive folder or file, no D1 write, no run row, nothing deleted from R2", async () => {
    const s = await setup();
    const old = await s.addFile(ago(100));
    await s.addFile(ago(10));
    const before = JSON.stringify((await s.raw.prepare(`SELECT * FROM expense_files ORDER BY id`).all()).results);
    const result = await s.run({ dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.candidates, 1);
    assert.deepEqual(result.files, [{ fileId: old.id, outcome: "would_archive", reusedDriveCopy: false }]);
    assert.deepEqual(s.fake.writes(), [], "no Drive write");
    assert.equal(s.fake.files.size, 0, "not even the folder");
    assert.ok(!s.trace.includes("r2:delete"));
    assert.ok(!s.trace.includes("d1:record") && !s.trace.includes("d1:r2_deleted"));
    assert.equal(s.r2.objects.size, 2);
    assert.equal(JSON.stringify((await s.raw.prepare(`SELECT * FROM expense_files ORDER BY id`).all()).results), before);
    assert.equal((await s.runs()).length, 0, "no run row");
    assert.equal(result.runId, null);
  });

  test("dry run with a pending cleanup and a stale Drive copy still writes nothing", async () => {
    const s = await setup();
    const a = await s.addFile(ago(100));
    s.r2.failDelete = true;
    await s.run();
    s.r2.failDelete = false;
    const b = await s.addFile(ago(100));
    await s.drive.upload(b.key, PDF(253), "application/pdf");
    const writes = s.fake.writes().length;
    const runsBefore = (await s.runs()).length;
    const result = await s.run({ dryRun: true });
    assert.deepEqual(
      result.files.map((f) => f.outcome).sort(),
      ["would_archive", "would_clean"]
    );
    assert.equal(s.fake.writes().length, writes);
    assert.ok(s.r2.objects.has(a.key), "cleanup not done in a dry run");
    assert.equal((await s.runs()).length, runsBefore);
  });
});

describe("schema and worker wiring", () => {
  test("before migration 0019 the job does nothing and says why", async () => {
    const s = await setup({ skip: ["0019_receipt_storage_location.sql"] });
    s.r2.objects.set("receipts/x", PDF());
    const result = await s.run();
    assert.equal(result.status, "migration_pending");
    assert.equal(s.fake.calls.length, 0);
    assert.equal(s.r2.objects.size, 1);
    assert.equal(s.logs[0].reason, "migration_0019_pending");
  });

  test("the Worker skips without Drive secrets and defaults to a dry run", async () => {
    const s = await setup();
    const file = await s.addFile(ago(100));
    assert.equal(await archiveFromEnv({ RECEIPTS: s.r2, DB: s.db }, NOW), null);
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => s.fake.fetch(String(input), init)) as typeof fetch;
    try {
      const result = (await archiveFromEnv({ RECEIPTS: s.r2, DB: s.db, ...DRIVE_TEST_ENV }, NOW)) as { dryRun: boolean; candidates: number };
      assert.equal(result.dryRun, true, "unset ARCHIVE_DRY_RUN means dry run");
      assert.equal(result.candidates, 1);
      assert.equal((await s.row(file.id))?.storage_backend, "r2");
      const real = (await archiveFromEnv({ RECEIPTS: s.r2, DB: s.db, ...DRIVE_TEST_ENV, ARCHIVE_DRY_RUN: "0" }, NOW)) as { archived: number };
      assert.equal(real.archived, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
