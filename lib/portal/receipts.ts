/**
 * Receipt and invoice files for expenses (FE-25). Reference only: the bytes are never read for
 * content, only sniffed for their type. Stored in a private R2 bucket (binding RECEIPTS) under a
 * random key, through a storage adapter that can later be Google Drive (FE-46). Metadata lives in
 * D1 (expense_files, migration 0018).
 *
 * Fail closed: with no RECEIPTS binding, or before 0018 is applied, uploads and downloads answer
 * 503 receipts_unavailable. Everything else on the expense routes keeps working.
 */
import { inWindow, ownerCarWindows } from "./owner-car-windows";
import { isMaintenanceItemVisibleToOwner } from "./maintenance-approval-chain";
import { managerCarWindows, writableWindow, type PartyCarWindow } from "./party-windows";
import type { PortalD1 } from "./d1";
import { DriveClient, DriveError, driveConfigFromEnv } from "./drive";
import type { PortalEnv } from "./env";
import { json, readJson, validationError } from "./http";

/**
 * The storage adapter every receipt read and write goes through. It is the small slice of
 * Cloudflare's R2Bucket the portal uses, so the R2 binding is the R2 adapter as is, and tests pass an
 * in-memory fake. Other backends (Google Drive, or both at once while moving) implement the same
 * three methods. See "Storage backends" below and docs/receipts-storage-migration.md.
 *
 * Keys are backend-neutral: `receipts/<uuid>`. They are never a bucket path, a Drive file ID or a
 * file name, so the same key finds the same file on any backend.
 */
export interface ReceiptBucket {
  put(key: string, value: ArrayBuffer | Uint8Array, options?: unknown): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}
export type ReceiptStorage = ReceiptBucket;

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
/** Multipart framing and the JSON part add a little to the file itself. */
export const MAX_RECEIPT_REQUEST_BYTES = MAX_RECEIPT_BYTES + 64 * 1024;

export type ReceiptType = "application/pdf" | "image/jpeg" | "image/png" | "image/heic";

export type ReceiptJson = { id: number; name: string; type: ReceiptType; sizeBytes: number };

export type ReceiptFileRow = {
  id: number;
  r2_key: string;
  name: string;
  content_type: ReceiptType;
  size_bytes: number;
  sha256: string;
  uploaded_by: number;
  /** Where the bytes live (migration 0019). Before 0019 is applied every row reads as r2. */
  storage_backend: "r2" | "drive";
  /** The verified Drive copy, set together with storage_backend = 'drive' by the archive job. */
  drive_file_id: string | null;
  /** Set once the R2 copy of an archived file is gone. A drive row with this null still has an R2 copy. */
  r2_deleted_at: string | null;
};

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif"]);

/** The type found from the file's first bytes. Extension and browser type are never trusted. */
export function sniffReceiptType(bytes: Uint8Array): ReceiptType | null {
  const startsWith = (sig: number[], at = 0) => sig.every((value, i) => bytes[at + i] === value);
  if (bytes.length >= 5 && startsWith([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  if (bytes.length >= 3 && startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytes.length >= 8 && startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (bytes.length >= 12 && startsWith([0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (HEIC_BRANDS.has(brand)) return "image/heic";
  }
  return null;
}

/** A display name only: no path parts, no control or markup characters, at most 120 chars. */
export function cleanReceiptName(raw: string | undefined, type: ReceiptType): string {
  const fallback = { "application/pdf": "receipt.pdf", "image/jpeg": "receipt.jpg", "image/png": "receipt.png", "image/heic": "receipt.heic" }[type];
  let name = (raw ?? "").split(/[\\/]/).pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f"<>:*?|;]/g, "").replace(/\s+/g, " ").trim();
  name = name.replace(/^\.+/, "");
  if (!name) return fallback;
  if (name.length > 120) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
    name = name.slice(0, 120 - ext.length) + ext;
  }
  return name;
}

// ---------------------------------------------------------------------------------------------
// Storage backends (FE-46). RECEIPTS_BACKEND picks one; unset means r2, exactly as before.
//   r2    the RECEIPTS binding only (default; the object returned is the binding itself)
//   drive Google Drive only (needs the GOOGLE_DRIVE_* secrets; without them it fails closed, 503)
//   dual  writes go to R2 and Drive; reads come from RECEIPTS_READ_FROM (r2 by default)
// An unknown value, or a backend that is not ready, answers 503 receipts_unavailable. It never
// quietly falls back to another backend. Moving backends is a config change plus the copy script
// (scripts/receipts-copy-to-drive.ts); no schema change. See docs/receipts-storage-migration.md.
// ---------------------------------------------------------------------------------------------

export const RECEIPT_BACKENDS = ["r2", "drive", "dual"] as const;
export type ReceiptBackend = (typeof RECEIPT_BACKENDS)[number];
export type ReceiptReadFrom = "r2" | "drive";

/** null means the setting is not a known value. Unset or blank is "r2". */
export function receiptBackendSetting(env: PortalEnv): ReceiptBackend | null {
  const raw = (env.RECEIPTS_BACKEND ?? "").trim().toLowerCase();
  if (raw === "") return "r2";
  return (RECEIPT_BACKENDS as readonly string[]).includes(raw) ? (raw as ReceiptBackend) : null;
}

export function receiptReadFromSetting(env: PortalEnv): ReceiptReadFrom | null {
  const raw = (env.RECEIPTS_READ_FROM ?? "").trim().toLowerCase();
  if (raw === "") return "r2";
  return raw === "r2" || raw === "drive" ? raw : null;
}

/** Kept for callers of the FE-46 stub; nothing throws it now that the Drive adapter is real. */
export class ReceiptBackendNotImplementedError extends Error {
  constructor(backend: string) {
    super(`The ${backend} receipts backend is not implemented yet`);
    this.name = "ReceiptBackendNotImplementedError";
  }
}

/** The Drive client for this env, or null when any GOOGLE_DRIVE_* secret is missing. */
export function createDriveClient(env: PortalEnv): DriveClient | null {
  const config = driveConfigFromEnv(env);
  return config ? new DriveClient(config) : null;
}

/**
 * Google Drive adapter (Panamerica account, FE-48). Each file is stored in the app's own folder
 * under the neutral key (appProperties.objectKey = receipts/<uuid>; the Drive name is the key too,
 * never the person's file name). Scope drive.file; nothing is shared.
 */
export class DriveReceiptStorage implements ReceiptBucket {
  constructor(readonly client: DriveClient) {}

  async put(key: string, value: ArrayBuffer | Uint8Array, options?: unknown): Promise<unknown> {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    const type = (options as { httpMetadata?: { contentType?: string } } | undefined)?.httpMetadata?.contentType ?? "application/octet-stream";
    return this.client.upload(key, bytes, type);
  }

  async get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> {
    const meta = await this.client.findByKey(key);
    if (!meta) return null;
    return this.client.download(meta.id);
  }

  async delete(key: string): Promise<void> {
    const meta = await this.client.findByKey(key);
    if (meta) await this.client.delete(meta.id);
  }
}

/** The Drive adapter for this env, or null while the Drive secrets are not set. */
export function createDriveStorage(env: PortalEnv): ReceiptBucket | null {
  const client = createDriveClient(env);
  return client ? new DriveReceiptStorage(client) : null;
}

/**
 * Both backends in step while moving. Writes need both to succeed (if Drive fails, the R2 write is
 * undone and the upload fails), so a successful upload is always on both. Reads try `readFrom`
 * first and fall back to the other, so a gap in either copy never shows as a missing receipt.
 */
export class DualReceiptStorage implements ReceiptBucket {
  constructor(
    private readonly r2: ReceiptBucket,
    private readonly drive: ReceiptBucket,
    private readonly readFrom: ReceiptReadFrom = "r2"
  ) {}

  async put(key: string, value: ArrayBuffer | Uint8Array, options?: unknown): Promise<unknown> {
    await this.r2.put(key, value, options);
    try {
      await this.drive.put(key, value, options);
    } catch (error) {
      await this.r2.delete(key).catch(() => undefined);
      throw error;
    }
    return undefined;
  }

  async get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> {
    const [first, second] = this.readFrom === "drive" ? [this.drive, this.r2] : [this.r2, this.drive];
    let firstError: unknown = null;
    try {
      const found = await first.get(key);
      if (found) return found;
    } catch (error) {
      firstError = error;
    }
    try {
      return await second.get(key);
    } catch (error) {
      throw firstError ?? error;
    }
  }

  async delete(key: string): Promise<void> {
    const results = await Promise.allSettled([this.r2.delete(key), this.drive.delete(key)]);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}

/** Picks the adapter for RECEIPTS_BACKEND. `overrides.drive` lets tests supply a fake Drive. */
export function selectReceiptStorage(env: PortalEnv, overrides: { drive?: ReceiptBucket | null } = {}): ReceiptBucket | null {
  const backend = receiptBackendSetting(env);
  if (!backend) return null;
  const bound = env.RECEIPTS;
  const r2 = bound && typeof bound.put === "function" ? bound : null;
  if (backend === "r2") return r2;
  const drive = overrides.drive !== undefined ? overrides.drive : createDriveStorage(env);
  if (backend === "drive") return drive;
  const readFrom = receiptReadFromSetting(env);
  if (!readFrom || !r2 || !drive) return null;
  return new DualReceiptStorage(r2, drive, readFrom);
}

/** The adapter every receipt route uses. Same name and meaning as before; now backend-aware. */
export function receiptBucket(env: PortalEnv): ReceiptBucket | null {
  return selectReceiptStorage(env);
}

export function receiptsUnavailable(reason: "not_configured" | "migration_pending" | "drive_error"): Response {
  return json({ error: "receipts_unavailable", reason }, 503);
}

export function isMissingSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such (table|column)/i.test(message);
}

/** True once migration 0018 is applied. */
export async function receiptSchemaReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT 1 AS ok FROM expense_files LIMIT 1`).first();
    await db.prepare(`SELECT file_id FROM expenses LIMIT 1`).first();
    return true;
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

/**
 * True once migration 0040 is applied: business_expenses.file_id exists, so an admin (or the full team token)
 * can attach a receipt to a business operating expense. False before 0040, and before 0033 (no table at all).
 */
export async function businessReceiptsReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT file_id FROM business_expenses LIMIT 1`).first();
    return true;
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

/**
 * Every table whose file_id column can point at an expense_files row (a file's "parent"). The ledger expense
 * and the request entry always (0018); the business expense once 0040 is applied. Every "does anything still
 * point at this file" check (who may open it, cleanup, the nightly orphan sweep and archive) uses this one
 * list, so a new parent cannot be forgotten in one place and orphan-swept in another.
 */
/**
 * True once migration 0048 is applied: maintenance_item_files exists, so quotes, invoices and statements can be
 * attached to a maintenance item.
 */
export async function maintenanceItemFilesReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT file_id, removed_at FROM maintenance_item_files LIMIT 1`).first();
    return true;
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

export async function receiptParentTables(db: PortalD1): Promise<string[]> {
  const tables = ["expenses", "expense_request_entries"];
  if (await businessReceiptsReady(db)) tables.push("business_expenses");
  if (await maintenanceItemFilesReady(db)) tables.push("maintenance_item_files");
  return tables;
}

/** SQL: true when any parent table points at the file id given by idExpr (a column or a bound parameter). */
export function receiptReferencedSql(tables: string[], idExpr: string): string {
  return (
    "(" +
    tables
      .map((table) => {
        // A maintenance attachment that was soft-removed no longer holds its file.
        const active = table === "maintenance_item_files" ? " AND " + table + ".removed_at IS NULL" : "";
        return "EXISTS (SELECT 1 FROM " + table + " WHERE " + table + ".file_id = " + idExpr + active + ")";
      })
      .join(" OR ") +
    ")"
  );
}

export function receiptJson(row: { file_id: number | null; file_name: string | null; file_type: string | null; file_size: number | null }): ReceiptJson | null {
  if (row.file_id === null || row.file_id === undefined || !row.file_name || !row.file_type) return null;
  return {
    id: Number(row.file_id),
    name: row.file_name,
    type: row.file_type as ReceiptType,
    sizeBytes: Number(row.file_size ?? 0),
  };
}

export type ReceiptUpload = { bytes: Uint8Array; type: ReceiptType; name: string; sha256: string };

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads and checks one uploaded file part. A Response means reject. */
export async function readReceiptPart(value: FormDataEntryValue | null): Promise<ReceiptUpload | null | Response> {
  if (value === null) return null;
  if (typeof value === "string") {
    return value.trim() ? validationError({ file: "Choose a file to upload, not text." }) : null;
  }
  if (value.size === 0) return validationError({ file: "That file is empty." });
  if (value.size > MAX_RECEIPT_BYTES) return json({ error: "file_too_large" }, 413);
  const bytes = new Uint8Array(await value.arrayBuffer());
  const type = sniffReceiptType(bytes);
  if (!type) return validationError({ file: "Use a PDF, JPG, PNG or HEIC file." });
  return { bytes, type, name: cleanReceiptName(value.name, type), sha256: await sha256Hex(bytes) };
}

/** `objectKey` is backend-neutral (see ReceiptBucket). It lives in the legacy-named column expense_files.r2_key. */
export type StoredReceipt = { fileId: number; objectKey: string };

/** The storage first, then the metadata row. If the row fails, the object is removed again. */
export async function storeReceipt(
  db: PortalD1,
  bucket: ReceiptBucket,
  upload: ReceiptUpload,
  actorId: number
): Promise<StoredReceipt> {
  const objectKey = `receipts/${crypto.randomUUID()}`;
  await bucket.put(objectKey, upload.bytes, { httpMetadata: { contentType: upload.type } });
  try {
    const result = await db
      .prepare(
        `INSERT INTO expense_files (r2_key, name, content_type, size_bytes, sha256, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(objectKey, upload.name, upload.type, upload.bytes.byteLength, upload.sha256, actorId)
      .run();
    return { fileId: Number(result.meta.last_row_id), objectKey };
  } catch (error) {
    await bucket.delete(objectKey).catch(() => undefined);
    throw error;
  }
}

/** Undo a stored receipt after a later D1 step failed. Best effort, never throws. */
export async function discardReceipt(db: PortalD1, bucket: ReceiptBucket, stored: StoredReceipt): Promise<void> {
  await db.prepare(`DELETE FROM expense_files WHERE id = ?`).bind(stored.fileId).run().catch(() => undefined);
  await bucket.delete(stored.objectKey).catch(() => undefined);
}

export async function getReceiptFile(db: PortalD1, fileId: number): Promise<ReceiptFileRow | null> {
  try {
    return await db
      .prepare(
        `SELECT id, r2_key, name, content_type, size_bytes, sha256, uploaded_by, storage_backend, drive_file_id, r2_deleted_at
         FROM expense_files WHERE id = ?`
      )
      .bind(fileId)
      .first<ReceiptFileRow>();
  } catch (error) {
    // Before migration 0019 there are no location columns: every file is on R2.
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    const row = await db
      .prepare(`SELECT id, r2_key, name, content_type, size_bytes, sha256, uploaded_by FROM expense_files WHERE id = ?`)
      .bind(fileId)
      .first<Omit<ReceiptFileRow, "storage_backend" | "drive_file_id" | "r2_deleted_at">>();
    return row ? { ...row, storage_backend: "r2", drive_file_id: null, r2_deleted_at: null } : null;
  }
}

/**
 * True while something still points at the file: a ledger expense (expenses.file_id), a request
 * entry of a request that still exists, or (after migration 0040) a business expense (admin-only). A file with no parent is an orphan: nobody can open it, not
 * even an admin, and the cleanup in receipt-cleanup.ts removes its row and stored object.
 */
export async function receiptHasParent(db: PortalD1, fileId: number): Promise<boolean> {
  const expense = await db.prepare(`SELECT 1 AS ok FROM expenses WHERE file_id = ? LIMIT 1`).bind(fileId).first<{ ok: number }>();
  if (expense) return true;
  const entry = await db
    .prepare(
      `SELECT 1 AS ok FROM expense_request_entries n JOIN expense_requests r ON r.id = n.request_id
       WHERE n.file_id = ? LIMIT 1`
    )
    .bind(fileId)
    .first<{ ok: number }>();
  if (entry) return true;
  // A business operating expense (migration 0040). Admin-only: canOpenReceipt never lets anyone else reach it.
  if (await businessReceiptsReady(db)) {
    const business = await db.prepare(`SELECT 1 AS ok FROM business_expenses WHERE file_id = ? LIMIT 1`).bind(fileId).first<{ ok: number }>();
    if (business) return true;
  }
  // An active attachment on a maintenance item (migration 0048). Soft-removed attachments do not count.
  if (!(await maintenanceItemFilesReady(db))) return false;
  const maintenance = await db
    .prepare(`SELECT 1 AS ok FROM maintenance_item_files WHERE file_id = ? AND removed_at IS NULL LIMIT 1`)
    .bind(fileId)
    .first<{ ok: number }>();
  return Boolean(maintenance);
}

/**
 * Who may open a file. The file must still have a parent (see receiptHasParent), for everyone.
 * Admin: any file that has one (business expense files included). Everyone else: only through one of two
 * links, so a business expense file is never reachable by an owner or manager.
 *  - a ledger expense inside one of their owner car windows (ownerCarWindows: the cars they own, from
 *    their start, and past windows read-only) via expenses.file_id, which is set only for owner-billed
 *    approvals and admin-form uploads, so internal-expense files are never reachable here;
 *  - a request entry they submitted (expense_request_entries.file_id).
 * Anything else is "not found", never "forbidden".
 */
export async function canOpenReceipt(db: PortalD1, fileId: number, accountId: number, isAdmin: boolean): Promise<boolean> {
  if (isAdmin) return receiptHasParent(db, fileId);
  const windows = await ownerCarWindows(db, accountId);
  if (windows.length > 0) {
    const linked = (
      await db
        .prepare(`SELECT e.id, e.car_id, e.entry_date FROM expenses e WHERE e.file_id = ?`)
        .bind(fileId)
        .all<{ id: number; car_id: number; entry_date: string }>()
    ).results;
    for (const e of linked) {
      if (!windows.some((w) => w.carId === Number(e.car_id) && inWindow(w, e.entry_date))) continue;
      if (await expenseLinkedToOpenMaintenance(db, Number(e.id))) continue;
      return true;
    }
  }
  const submitted = await db
    .prepare(
      `SELECT 1 AS ok FROM expense_request_entries n JOIN expense_requests r ON r.id = n.request_id
       WHERE n.file_id = ? AND r.source = 'manager' AND r.submitted_by_account_id = ? LIMIT 1`
    )
    .bind(fileId, accountId)
    .first<{ ok: number }>();
  if (submitted) return true;
  return canOpenMaintenanceItemFile(db, fileId, accountId);
}

/**
 * Maintenance item attachments (migration 0048), for a signed-in account that is not an admin. Only active
 * attachments count. Allowed:
 *  - the account that uploaded the attachment;
 *  - a manager who currently manages the attachment's car (an open, active assignment);
 *  - an owner with a window on the attachment's car (ownerCarWindows: the current owner, and a past owner read-only).
 * Everyone else cannot open it.
 */
async function expenseLinkedToOpenMaintenance(db: PortalD1, expenseId: number): Promise<boolean> {
  try {
    const viaLink = await db
      .prepare(
        `SELECT 1 AS ok
           FROM maintenance_links l
           JOIN maintenance_items i ON i.id = l.item_id
          WHERE l.link_type = 'expense' AND l.target_id = ? AND l.unlinked_at IS NULL
            AND i.status <> 'completed'
          LIMIT 1`
      )
      .bind(expenseId)
      .first<{ ok: number }>();
    if (viaLink) return true;
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  try {
    const viaEntry = await db
      .prepare(
        `SELECT 1 AS ok
           FROM expense_request_entries e
           JOIN maintenance_items i ON i.id = e.maintenance_item_id
          WHERE e.expense_id = ? AND e.maintenance_item_id IS NOT NULL
            AND i.status <> 'completed'
          LIMIT 1`
      )
      .bind(expenseId)
      .first<{ ok: number }>();
    if (viaEntry) return true;
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  return false;
}

async function canOpenMaintenanceItemFile(db: PortalD1, fileId: number, accountId: number): Promise<boolean> {
  if (!(await maintenanceItemFilesReady(db))) return false;
  const rows = (
    await db
      .prepare(`SELECT item_id, car_id, uploaded_by FROM maintenance_item_files WHERE file_id = ? AND removed_at IS NULL`)
      .bind(fileId)
      .all<{ item_id: number; car_id: number; uploaded_by: number }>()
  ).results;
  if (rows.length === 0) return false;
  if (rows.some((row) => Number(row.uploaded_by) === accountId)) return true;
  const carIds = new Set(rows.map((row) => Number(row.car_id)));

  for (const row of rows) {
    if (await isMaintenanceItemVisibleToOwner(db, Number(row.item_id), accountId)) return true;
  }

  let manager: { id: number } | null = null;
  try {
    manager = await db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(accountId).first<{ id: number }>();
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  if (!manager) return false;
  const byCar = new Map<number, PartyCarWindow[]>();
  for (const window of await managerCarWindows(db, Number(manager.id))) {
    const list = byCar.get(window.carId) ?? [];
    list.push(window);
    byCar.set(window.carId, list);
  }
  for (const carId of carIds) {
    const windows = byCar.get(carId);
    if (windows && writableWindow(windows)) return true;
  }
  return false;
}

function dispositionName(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function receiptHeaders(row: ReceiptFileRow, length: number): Record<string, string> {
  const inline = row.content_type !== "image/heic";
  return {
    "content-type": row.content_type,
    "content-length": String(length),
    "content-disposition": `${inline ? "inline" : "attachment"}; ${dispositionName(row.name)}`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
    "referrer-policy": "no-referrer",
  };
}

/**
 * GET /api/portal/files/:id for a signed-in account. Same URL and the same who-may-open rule for
 * every backend. Where the bytes come from follows the row's recorded location (migration 0019):
 * an archived file (storage_backend = 'drive') is streamed from Drive server-side, never shared or
 * redirected; everything else comes from the configured receipt storage exactly as before.
 * `deps.drive` lets tests pass a Drive client; otherwise it is built from the GOOGLE_DRIVE_* secrets.
 */
export async function receiptDownload(
  env: PortalEnv,
  db: PortalD1,
  fileId: number,
  account: { id: number; isAdmin: boolean },
  deps: { drive?: DriveClient | null } = {}
): Promise<Response> {
  const notFound = () => json({ error: "not_found" }, 404);
  let row: ReceiptFileRow | null;
  let allowed: boolean;
  try {
    row = await getReceiptFile(db, fileId);
    allowed = row ? await canOpenReceipt(db, fileId, account.id, account.isAdmin) : false;
  } catch (error) {
    if (isMissingSchema(error)) return notFound();
    throw error;
  }
  if (!row || !allowed) return notFound();
  return serveReceiptFile(env, row, deps);
}

/**
 * Streams one stored file with the safe receipt headers. Callers must have checked who may open it first.
 * Used by GET /api/portal/files/:id and by the team connector's receipt download routes.
 */
export async function serveReceiptFile(
  env: PortalEnv,
  row: ReceiptFileRow,
  deps: { drive?: DriveClient | null } = {}
): Promise<Response> {
  const notFound = () => json({ error: "not_found" }, 404);
  if (row.storage_backend === "drive") {
    if (!row.drive_file_id) return notFound();
    const drive = deps.drive !== undefined ? deps.drive : createDriveClient(env);
    if (!drive) return receiptsUnavailable("not_configured");
    let upstream: Response | null;
    try {
      upstream = await drive.download(row.drive_file_id);
    } catch (error) {
      if (!(error instanceof DriveError)) throw error;
      console.log(JSON.stringify({ receiptsDownload: "drive_error", fileId: row.id, step: error.step, status: error.status }));
      return receiptsUnavailable("drive_error");
    }
    if (!upstream || !upstream.body) return notFound();
    return new Response(upstream.body, { status: 200, headers: receiptHeaders(row, Number(row.size_bytes)) });
  }
  const bucket = receiptBucket(env);
  if (!bucket) return receiptsUnavailable("not_configured");
  const object = await bucket.get(row.r2_key);
  if (!object) return notFound();
  const bytes = await object.arrayBuffer();
  return new Response(bytes, { status: 200, headers: receiptHeaders(row, bytes.byteLength) });
}

// ---------------------------------------------------------------------------------------------
// Shared request readers for every route that takes a receipt: the admin car expense form, the admin business
// expense form, and the team connector. One size cap, one type sniff, one multipart shape everywhere.
// ---------------------------------------------------------------------------------------------

export type ReceiptBodyUpload = { body: unknown; file: ReceiptUpload | null };

/**
 * JSON works as before. multipart/form-data carries the same JSON in a "data" field plus an optional "file"
 * part (PDF, JPG, PNG or HEIC, up to 10 MB). A Response means reject.
 */
export async function readBodyWithReceipt(
  request: Request
): Promise<{ ok: true; value: ReceiptBodyUpload } | { ok: false; response: Response }> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("multipart/form-data")) {
    const body = await readJson(request);
    return body.ok ? { ok: true, value: { body: body.value, file: null } } : { ok: false, response: body.response };
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RECEIPT_REQUEST_BYTES) {
    return { ok: false, response: json({ error: "file_too_large" }, 413) };
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return { ok: false, response: validationError({ file: "Could not read that upload." }) };
  }
  const data = form.get("data");
  if (typeof data !== "string" || !data.trim() || data.length > 100_000) {
    return { ok: false, response: json({ error: "invalid_json" }, 400) };
  }
  let body: unknown;
  try {
    body = JSON.parse(data) as unknown;
  } catch {
    return { ok: false, response: json({ error: "invalid_json" }, 400) };
  }
  const file = await readReceiptPart(form.get("file"));
  if (file instanceof Response) return { ok: false, response: file };
  return { ok: true, value: { body, file } };
}

/** A multipart request with exactly one "file" part (attach or replace). A Response means reject. */
export async function readReceiptFileOnly(request: Request): Promise<ReceiptUpload | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RECEIPT_REQUEST_BYTES) return json({ error: "file_too_large" }, 413);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().includes("multipart/form-data")) {
    return validationError({ file: "Send the file as multipart form data." });
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return validationError({ file: "Could not read that upload." });
  }
  const file = await readReceiptPart(form.get("file"));
  if (file === null) return validationError({ file: "Choose a file to upload." });
  return file;
}

/** Stores the file (storage first, then its row). A Response means the upload cannot be stored (503). */
export async function storeReceiptUpload(
  db: PortalD1,
  env: PortalEnv | undefined,
  file: ReceiptUpload,
  actorId: number
): Promise<{ stored: StoredReceipt; bucket: ReceiptBucket } | Response> {
  const bucket = env ? receiptBucket(env) : null;
  if (!bucket) return receiptsUnavailable("not_configured");
  try {
    return { stored: await storeReceipt(db, bucket, file, actorId), bucket };
  } catch (error) {
    if (isMissingSchema(error)) return receiptsUnavailable("migration_pending");
    throw error;
  }
}
