/**
 * Removing a receipt file for good (FE-49). Used by every path that deletes an expense or unlinks
 * or replaces its file, and by the nightly job's orphan sweep (lib/portal/receipts-archive.ts).
 *
 * Rules:
 *  - A file is removed only when nothing points at it any more (no expense, no request entry, no business
 *    expense after migration 0040).
 *    A file shared by an approved ledger expense and its request entry stays while either remains.
 *  - The stored object goes first, on whichever backend holds it (R2, Drive, or both for an archived
 *    row whose R2 delete had failed), then the expense_files row. The row delete is a
 *    compare-and-delete on storage_backend, so a file the archive job moved to Drive in the meantime
 *    is noticed and cleaned up on the other side too.
 *  - A storage failure never fails the caller and is never silent: it logs one console.error line
 *    and one structured JSON line (objectKey, backend, driveFileId, step, reason). The row is KEPT,
 *    because it is the only record of where the object is. It is safe to keep: the file route needs a
 *    parent (receiptHasParent), so a parentless row is never served. The nightly job's orphan sweep
 *    retries it (storage delete is idempotent).
 */
import type { PortalD1 } from "./d1";
import { DriveError } from "./drive";
import type { PortalEnv } from "./env";
import {
  createDriveClient,
  getReceiptFile,
  receiptBucket,
  receiptHasParent,
  receiptParentTables,
  receiptReferencedSql,
  type ReceiptFileRow,
} from "./receipts";

export interface KeyDeleter {
  delete(key: string): Promise<void>;
}
export interface DriveDeleter {
  findByKey(objectKey: string): Promise<{ id: string } | null>;
  delete(fileId: string): Promise<void>;
}
export type CleanupStores = {
  /** Where an r2 row's object lives: the configured adapter (R2, Drive, or both). */
  storage: KeyDeleter | null;
  /** The R2 bucket itself, for the leftover R2 copy of an archived (drive) row. */
  r2: KeyDeleter | null;
  /** Drive, for archived rows. */
  drive: DriveDeleter | null;
};

export type ReleaseResult = "deleted" | "in_use" | "gone" | "storage_failed";

/** Files without a parent younger than this are left alone: an upload and its expense land together. */
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

const MAX_ATTEMPTS = 3;

function reasonOf(error: unknown): { step: string | null; reason: string } {
  if (error instanceof DriveError) return { step: error.step, reason: `drive_${error.step}_${error.status}` };
  const message = error instanceof Error ? error.message : String(error);
  return { step: null, reason: message.slice(0, 200) };
}

function logStorageFailure(row: ReceiptFileRow, where: string, error: unknown, context: string): void {
  const { step, reason } = reasonOf(error);
  console.error(
    `[receipts] STORAGE DELETE FAILED for file ${row.id} (${row.r2_key}) on ${where}: ${reason}. The row is kept so the nightly sweep can retry. (${context})`
  );
  console.log(
    JSON.stringify({
      receiptsCleanup: "storage_delete_failed",
      fileId: row.id,
      objectKey: row.r2_key,
      backend: row.storage_backend,
      driveFileId: row.drive_file_id,
      where,
      step,
      reason,
      context,
    })
  );
}

/** Deletes the object(s) for this row. Returns the places that failed (empty = all gone). */
async function deleteStored(row: ReceiptFileRow, stores: CleanupStores, context: string): Promise<boolean> {
  let ok = true;
  const attempt = async (where: string, fn: (() => Promise<void>) | null) => {
    if (!fn) {
      ok = false;
      logStorageFailure(row, where, new Error("backend_not_configured"), context);
      return;
    }
    try {
      await fn();
    } catch (error) {
      ok = false;
      logStorageFailure(row, where, error, context);
    }
  };
  if (row.storage_backend === "drive") {
    const drive = stores.drive;
    await attempt(
      "drive",
      drive &&
        (async () => {
          const id = row.drive_file_id ?? (await drive.findByKey(row.r2_key))?.id ?? null;
          if (id) await drive.delete(id);
        })
    );
    if (!row.r2_deleted_at) {
      const r2 = stores.r2;
      await attempt("r2", r2 && (() => r2.delete(row.r2_key)));
    }
  } else {
    const storage = stores.storage;
    await attempt("storage", storage && (() => storage.delete(row.r2_key)));
  }
  return ok;
}

async function deleteRow(db: PortalD1, row: ReceiptFileRow): Promise<number> {
  // Every parent table (business_expenses too once migration 0040 is applied): see receiptParentTables.
  const unreferenced = "NOT " + receiptReferencedSql(await receiptParentTables(db), "?1");
  try {
    const res = await db
      .prepare(`DELETE FROM expense_files WHERE id = ?1 AND storage_backend = ?2 AND ${unreferenced}`)
      .bind(row.id, row.storage_backend)
      .run();
    return Number(res.meta.changes ?? 0);
  } catch (error) {
    // Before migration 0019 there is no storage_backend column; every file is on R2.
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    const res = await db.prepare(`DELETE FROM expense_files WHERE id = ?1 AND ${unreferenced}`).bind(row.id).run();
    return Number(res.meta.changes ?? 0);
  }
}

/**
 * Removes one file if nothing refers to it. Never throws. `context` names the caller for the logs
 * (for example "expense.delete"). See the file header for the rules.
 */
export async function releaseReceipt(db: PortalD1, stores: CleanupStores, fileId: number | null | undefined, context: string): Promise<ReleaseResult> {
  if (fileId === null || fileId === undefined || !Number.isInteger(Number(fileId))) return "gone";
  const id = Number(fileId);
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const row = await getReceiptFile(db, id);
      if (!row) return "gone";
      if (await receiptHasParent(db, id)) return "in_use";
      if (!(await deleteStored(row, stores, context))) return "storage_failed";
      if ((await deleteRow(db, row)) === 1) return "deleted";
      // The row changed under us (the archive job moved it, or something linked it again). Look again.
    }
    console.error(`[receipts] file ${id} kept: its row kept changing during cleanup (${context})`);
    return "storage_failed";
  } catch (error) {
    const { reason } = reasonOf(error);
    console.error(`[receipts] cleanup of file ${id} failed (${context}): ${reason}`);
    console.log(JSON.stringify({ receiptsCleanup: "cleanup_error", fileId: id, reason, context }));
    return "storage_failed";
  }
}

/** The stores for a portal request, from its bindings and secrets. */
export function cleanupStoresFromEnv(env: PortalEnv | undefined): CleanupStores {
  const e = env ?? {};
  const bound = e.RECEIPTS;
  return {
    storage: receiptBucket(e),
    r2: bound && typeof bound.delete === "function" ? bound : null,
    drive: createDriveClient(e),
  };
}

export function releaseReceiptForEnv(db: PortalD1, env: PortalEnv | undefined, fileId: number | null | undefined, context: string): Promise<ReleaseResult> {
  return releaseReceipt(db, cleanupStoresFromEnv(env), fileId, context);
}
