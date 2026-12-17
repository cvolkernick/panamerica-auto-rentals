/**
 * Nightly receipt archive (FE-48): receipts uploaded more than 90 days ago move from R2 to the
 * Panamerica Google Drive. Runs in the scheduled Worker workers/receipts-archive (not deployed by CI).
 *
 * For each file, strictly in this order, and only going on when the step before succeeded:
 *   1. r2_get         read the bytes from R2
 *   2. verify_source  size and sha256 equal the expense_files row
 *   3. drive_find     reuse this key's Drive copy from an earlier, interrupted run if there is one
 *   4. drive_upload   otherwise upload (Drive name and appProperties.objectKey = the neutral key)
 *   5. verify_copy    Drive's size and sha256 equal the row (a bad copy is deleted from Drive again)
 *   6. record         expense_files.storage_backend = 'drive', drive_file_id, archived_at
 *   7. r2_delete      delete from R2, then set r2_deleted_at
 * Any failure leaves the file on R2 (the row still says r2, or, if only step 7 failed, the row says
 * drive and the next run's cleanup pass deletes the R2 copy after re-checking the Drive copy).
 * Each step logs one JSON line; failures are counted in receipt_archive_runs.
 *
 * Only files that still have a parent (an expense, or a request entry) are candidates. A file whose
 * expense was deleted is never copied to Drive. If the expense is deleted while a file is mid-archive,
 * the step that notices (r2_get missing, or record finding no row) removes any Drive copy this run
 * made or reused, counts the file as skipped_deleted (not a failure), and moves on.
 *
 * Orphan sweep (FE-49): first in every run, files with no parent that are older than 24 hours (an
 * upload and its expense land together, so that never catches a fresh upload) get their stored
 * object(s) and row removed, up to maxFiles. This retries any delete the portal could not finish
 * (storage down at the time), because the portal keeps the row exactly for that. Dry run only counts.
 *
 * Safe to re-run: candidates are only rows still on r2; an existing verified Drive copy is reused,
 * not duplicated; the record step only changes a row that still says r2.
 * Dry run: reads only. No Drive folder or file, no D1 write (not even a run row), no R2 delete.
 */
import type { PortalD1 } from "./d1";
import type { DriveFileMeta } from "./drive";
import { ORPHAN_GRACE_MS, releaseReceipt } from "./receipt-cleanup";
import { receiptParentTables, receiptReferencedSql } from "./receipts";

export const ARCHIVE_AFTER_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Files per run. Keeps one invocation well inside the Workers subrequest limit (about 6 per file). */
export const DEFAULT_ARCHIVE_MAX_FILES = 8;

export interface ArchiveR2 {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}

/** The slice of DriveClient the job uses (lib/portal/drive.ts). */
export interface ArchiveDrive {
  findByKey(objectKey: string): Promise<DriveFileMeta | null>;
  upload(objectKey: string, bytes: Uint8Array, contentType: string): Promise<DriveFileMeta>;
  getMeta(fileId: string): Promise<DriveFileMeta | null>;
  download(fileId: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(fileId: string): Promise<void>;
}

export type ArchiveStep =
  | "r2_get"
  | "verify_source"
  | "drive_find"
  | "drive_upload"
  | "verify_copy"
  | "record"
  | "r2_delete"
  | "cleanup_verify"
  | "cleanup_r2_delete";

export type ArchiveFileResult = {
  fileId: number;
  outcome:
    | "archived"
    | "would_archive"
    | "r2_cleaned"
    | "would_clean"
    | "skipped_deleted"
    | "orphan_removed"
    | "would_remove_orphan"
    | "failed";
  step?: ArchiveStep;
  reason?: string;
  driveFileId?: string;
  reusedDriveCopy?: boolean;
};

export type ArchiveResult = {
  status: "ok" | "partial" | "migration_pending" | "error";
  dryRun: boolean;
  cutoff: string;
  runId: number | null;
  candidates: number;
  archived: number;
  r2Cleaned: number;
  /** Parentless files removed by the sweep. */
  orphansRemoved: number;
  failed: number;
  files: ArchiveFileResult[];
};

export type ArchiveOptions = {
  db: PortalD1;
  r2: ArchiveR2;
  drive: ArchiveDrive;
  now?: Date;
  dryRun?: boolean;
  maxFiles?: number;
  log?: (line: string) => void;
};

type CandidateRow = { id: number; r2_key: string; content_type: string; size_bytes: number; sha256: string; created_at: string };
type CleanupRow = { id: number; r2_key: string; size_bytes: number; sha256: string; drive_file_id: string | null };

/** Files uploaded strictly before this instant are archived (exactly 90 days old is not yet). */
export function archiveCutoff(now: Date, days = ARCHIVE_AFTER_DAYS): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

class StepError extends Error {
  constructor(
    readonly step: ArchiveStep,
    readonly reason: string
  ) {
    super(`${step}: ${reason}`);
  }
}

function reasonOf(error: unknown): string {
  if (error instanceof StepError) return error.reason;
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
}

async function step<T>(name: ArchiveStep, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof StepError) throw error;
    throw new StepError(name, reasonOf(error));
  }
}

/** True when the Drive copy matches the row: size, and sha256 (Drive's checksum, else re-hashed). */
async function driveCopyMatches(drive: ArchiveDrive, meta: DriveFileMeta, size: number, sha256: string): Promise<string | null> {
  if (meta.trashed) return "drive_copy_trashed";
  if (meta.size !== null && meta.size !== size) return "drive_size_mismatch";
  if (meta.sha256) return meta.sha256 === sha256.toLowerCase() ? null : "drive_sha256_mismatch";
  const body = await drive.download(meta.id);
  if (!body) return "drive_copy_missing";
  const bytes = new Uint8Array(await body.arrayBuffer());
  if (bytes.byteLength !== size) return "drive_size_mismatch";
  return (await sha256Hex(bytes)) === sha256.toLowerCase() ? null : "drive_sha256_mismatch";
}

export async function archiveSchemaReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT storage_backend, drive_file_id, archived_at, r2_deleted_at FROM expense_files LIMIT 1`).first();
    await db.prepare(`SELECT id FROM receipt_archive_runs LIMIT 1`).first();
    return true;
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

export async function runArchive(options: ArchiveOptions): Promise<ArchiveResult> {
  const { db, r2, drive } = options;
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_ARCHIVE_MAX_FILES));
  const log = options.log ?? ((line: string) => console.log(line));
  const cutoff = archiveCutoff(now);
  const emit = (fields: Record<string, unknown>) => log(JSON.stringify({ receiptsArchive: true, dryRun, ...fields }));
  const result: ArchiveResult = { status: "ok", dryRun, cutoff, runId: null, candidates: 0, archived: 0, r2Cleaned: 0, orphansRemoved: 0, failed: 0, files: [] };

  if (!(await archiveSchemaReady(db))) {
    result.status = "migration_pending";
    emit({ event: "skipped", reason: "migration_0019_pending" });
    return result;
  }

  const stamp = () => new Date().toISOString();
  if (!dryRun) {
    const run = await db.prepare(`INSERT INTO receipt_archive_runs (started_at, cutoff) VALUES (?, ?)`).bind(now.toISOString(), cutoff).run();
    result.runId = Number(run.meta.last_row_id);
  }
  emit({ event: "start", cutoff, maxFiles, runId: result.runId });

  const fail = (fileId: number, error: unknown, fallback: ArchiveStep) => {
    const stepName = error instanceof StepError ? error.step : fallback;
    const reason = reasonOf(error);
    result.failed += 1;
    result.files.push({ fileId, outcome: "failed", step: stepName, reason });
    emit({ event: "file_failed", fileId, step: stepName, reason, leftOn: "r2" });
  };

  // Every table that can hold a file (business_expenses too once migration 0040 is applied), so a business expense
  // receipt is never mistaken for an orphan and is archived like the others. See receiptParentTables.
  const referenced = receiptReferencedSql(await receiptParentTables(db), "expense_files.id");

  try {
    // Orphan sweep: files nothing points at any more (see the header). Before everything else, so a
    // parentless row is never copied to Drive.
    const orphans = await db
      .prepare(
        `SELECT id FROM expense_files
         WHERE created_at < ?
           AND NOT ${referenced}
         ORDER BY id LIMIT ?`
      )
      .bind(new Date(now.getTime() - ORPHAN_GRACE_MS).toISOString(), maxFiles)
      .all<{ id: number }>();
    for (const orphan of orphans.results) {
      if (dryRun) {
        result.files.push({ fileId: orphan.id, outcome: "would_remove_orphan" });
        emit({ event: "would_remove_orphan", fileId: orphan.id });
        continue;
      }
      // An r2 row may also have a Drive copy from an interrupted run (uploaded, never recorded): the
      // sweep removes that by its neutral key too, so nothing is left behind on either side.
      const storage = {
        delete: async (key: string) => {
          await r2.delete(key);
          const stray = await drive.findByKey(key);
          if (stray) await drive.delete(stray.id);
        },
      };
      const released = await releaseReceipt(db, { storage, r2, drive }, orphan.id, "archive.orphan_sweep");
      if (released === "deleted" || released === "gone") {
        result.orphansRemoved += 1;
        result.files.push({ fileId: orphan.id, outcome: "orphan_removed" });
        emit({ event: "orphan_removed", fileId: orphan.id });
      } else if (released === "storage_failed") {
        fail(orphan.id, new StepError("cleanup_r2_delete", "orphan_storage_delete_failed"), "cleanup_r2_delete");
      }
    }

    // Cleanup pass: rows already recorded on Drive whose R2 delete failed last time.
    const cleanup = await db
      .prepare(
        `SELECT id, r2_key, size_bytes, sha256, drive_file_id FROM expense_files
         WHERE storage_backend = 'drive' AND r2_deleted_at IS NULL ORDER BY id LIMIT ?`
      )
      .bind(maxFiles)
      .all<CleanupRow>();
    for (const row of cleanup.results) {
      try {
        await step("cleanup_verify", async () => {
          if (!row.drive_file_id) throw new StepError("cleanup_verify", "no_drive_file_id");
          const meta = await drive.getMeta(row.drive_file_id);
          if (!meta) throw new StepError("cleanup_verify", "drive_copy_missing");
          const bad = await driveCopyMatches(drive, meta, Number(row.size_bytes), row.sha256);
          if (bad) throw new StepError("cleanup_verify", bad);
        });
        if (dryRun) {
          result.files.push({ fileId: row.id, outcome: "would_clean" });
          emit({ event: "would_clean", fileId: row.id });
          continue;
        }
        await step("cleanup_r2_delete", () => r2.delete(row.r2_key));
        await db.prepare(`UPDATE expense_files SET r2_deleted_at = ? WHERE id = ? AND r2_deleted_at IS NULL`).bind(stamp(), row.id).run();
        result.r2Cleaned += 1;
        result.files.push({ fileId: row.id, outcome: "r2_cleaned" });
        emit({ event: "r2_cleaned", fileId: row.id });
      } catch (error) {
        fail(row.id, error, "cleanup_r2_delete");
      }
    }

    const candidates = await db
      .prepare(
        `SELECT id, r2_key, content_type, size_bytes, sha256, created_at FROM expense_files
         WHERE storage_backend = 'r2' AND created_at < ?
           AND ${referenced}
         ORDER BY created_at, id LIMIT ?`
      )
      .bind(cutoff, maxFiles)
      .all<CandidateRow>();
    result.candidates = candidates.results.length;

    for (const row of candidates.results) {
      const size = Number(row.size_bytes);
      let uploadedId: string | null = null;
      let driveCopyId: string | null = null;
      try {
        const object = await step("r2_get", () => r2.get(row.r2_key));
        if (!object) throw new StepError("r2_get", "r2_object_missing");
        const bytes = new Uint8Array(await step("r2_get", () => object.arrayBuffer()));
        await step("verify_source", async () => {
          if (bytes.byteLength !== size) throw new StepError("verify_source", "r2_size_mismatch");
          if ((await sha256Hex(bytes)) !== row.sha256.toLowerCase()) throw new StepError("verify_source", "r2_sha256_mismatch");
        });

        let existing = await step("drive_find", () => drive.findByKey(row.r2_key));
        if (existing) {
          const bad = await step("drive_find", () => driveCopyMatches(drive, existing as DriveFileMeta, size, row.sha256));
          if (bad) {
            if (dryRun) {
              existing = null;
            } else {
              await step("drive_find", () => drive.delete((existing as DriveFileMeta).id));
              emit({ event: "stale_drive_copy_removed", fileId: row.id, reason: bad });
              existing = null;
            }
          }
        }
        if (dryRun) {
          result.files.push({ fileId: row.id, outcome: "would_archive", reusedDriveCopy: Boolean(existing) });
          emit({ event: "would_archive", fileId: row.id, reuse: Boolean(existing) });
          continue;
        }

        let driveFileId: string;
        if (existing) {
          driveFileId = existing.id;
          driveCopyId = existing.id;
        } else {
          const made = await step("drive_upload", () => drive.upload(row.r2_key, bytes, row.content_type));
          if (!made.id) throw new StepError("drive_upload", "no_file_id");
          uploadedId = made.id;
          driveCopyId = made.id;
          driveFileId = made.id;
          emit({ event: "uploaded", fileId: row.id });
        }

        await step("verify_copy", async () => {
          const meta = await drive.getMeta(driveFileId);
          if (!meta) throw new StepError("verify_copy", "drive_copy_missing");
          const bad = await driveCopyMatches(drive, meta, size, row.sha256);
          if (bad) throw new StepError("verify_copy", bad);
        });

        await step("record", async () => {
          const updated = await db
            .prepare(
              `UPDATE expense_files SET storage_backend = 'drive', drive_file_id = ?, archived_at = ?
               WHERE id = ? AND storage_backend = 'r2'`
            )
            .bind(driveFileId, stamp(), row.id)
            .run();
          if (Number(updated.meta.changes) !== 1) throw new StepError("record", "row_changed");
        });
        uploadedId = null; // recorded: the Drive copy is now the file of record
        driveCopyId = null;
        result.archived += 1;
        emit({ event: "recorded", fileId: row.id });

        try {
          await r2.delete(row.r2_key);
          await db.prepare(`UPDATE expense_files SET r2_deleted_at = ? WHERE id = ?`).bind(stamp(), row.id).run();
          result.files.push({ fileId: row.id, outcome: "archived", driveFileId, reusedDriveCopy: Boolean(existing) });
          emit({ event: "archived", fileId: row.id });
        } catch (error) {
          // Recorded on Drive, but the R2 copy is still there; the next run's cleanup retries it.
          result.files.push({ fileId: row.id, outcome: "failed", step: "r2_delete", reason: reasonOf(error), driveFileId });
          result.failed += 1;
          emit({ event: "file_failed", fileId: row.id, step: "r2_delete", reason: reasonOf(error), leftOn: "r2+drive" });
        }
      } catch (error) {
        // The expense (and so the file) may have been deleted while this file was being archived.
        // If the row is gone, remove any Drive copy this run made or reused and skip: not a failure.
        const stillThere = await db.prepare(`SELECT 1 AS ok FROM expense_files WHERE id = ?`).bind(row.id).first<{ ok: number }>().catch(() => ({ ok: 1 }));
        if (!stillThere) {
          if (driveCopyId) await drive.delete(driveCopyId).catch(() => undefined);
          result.files.push({ fileId: row.id, outcome: "skipped_deleted", step: error instanceof StepError ? error.step : undefined });
          emit({ event: "file_deleted_mid_archive", fileId: row.id, driveCopyRemoved: Boolean(driveCopyId) });
          continue;
        }
        if (uploadedId && (error instanceof StepError ? error.step === "verify_copy" : false)) {
          await drive.delete(uploadedId).catch(() => undefined);
        }
        fail(row.id, error, "r2_get");
      }
    }
    result.status = result.failed > 0 ? "partial" : "ok";
  } catch (error) {
    result.status = "error";
    emit({ event: "run_error", reason: reasonOf(error) });
    if (result.runId !== null) await finishRun(db, result, reasonOf(error)).catch(() => undefined);
    throw error;
  }

  if (result.runId !== null) await finishRun(db, result, null);
  emit({ event: "finish", status: result.status, candidates: result.candidates, archived: result.archived, r2Cleaned: result.r2Cleaned, orphansRemoved: result.orphansRemoved, failed: result.failed, runId: result.runId });
  return result;
}

async function finishRun(db: PortalD1, result: ArchiveResult, error: string | null): Promise<void> {
  await db
    .prepare(
      `UPDATE receipt_archive_runs SET finished_at = ?, candidates = ?, archived = ?, r2_cleaned = ?, failed = ?, status = ?, error = ?
       WHERE id = ?`
    )
    .bind(new Date().toISOString(), result.candidates, result.archived, result.r2Cleaned, result.failed, result.status, error, result.runId)
    .run();
}
