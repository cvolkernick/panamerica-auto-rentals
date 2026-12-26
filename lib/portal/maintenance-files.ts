/**
 * Quote, invoice and statement files attached to a maintenance item (FE-190, migration 0048).
 *
 * The bytes go through the existing receipt storage: expense_files metadata, the private RECEIPTS bucket,
 * the same PDF/JPEG/PNG/HEIC sniff and 10 MB cap, and the auth-gated GET /api/portal/files/:id route.
 * Removing an attachment is a soft remove (removed_at, removed_by); the stored file is left for the nightly
 * orphan sweep, which only removes a file once nothing active points at it.
 *
 * Before 0048 is applied, reads answer files: [] with filesAvailable: false and writes answer
 * 503 receipts_unavailable migration_pending. Nothing else on the maintenance routes changes.
 */
import type { PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { json, validationError } from "./http";
import type { FieldErrors } from "./validate";
import type { MaintenanceActor } from "./maintenance";
import {
  MAX_RECEIPT_REQUEST_BYTES,
  discardReceipt,
  isMissingSchema,
  maintenanceItemFilesReady,
  readReceiptPart,
  receiptsUnavailable,
  storeReceiptUpload,
  type ReceiptType,
} from "./receipts";

export const MAINTENANCE_FILE_KINDS = ["quote", "invoice", "statement", "photo", "other"] as const;
export type MaintenanceFileKind = (typeof MAINTENANCE_FILE_KINDS)[number];

export type MaintenanceItemFileJson = {
  /** The attachment id (maintenance_item_files.id), used to remove it. */
  id: number;
  fileId: number;
  name: string;
  type: ReceiptType;
  sizeBytes: number;
  documentKind: MaintenanceFileKind;
  uploadedAt: string;
  uploadedByUserId: number;
  fileUrl: string;
  canRemove: boolean;
};

type FileRow = {
  id: number;
  file_id: number;
  document_kind: MaintenanceFileKind;
  uploaded_by: number;
  created_at: string;
  name: string | null;
  content_type: ReceiptType | null;
  size_bytes: number | null;
};

function canRemoveFile(actor: MaintenanceActor, uploadedBy: number): boolean {
  if (actor.type === "admin") return true;
  if (actor.type === "manager") return uploadedBy === actor.userId;
  return false;
}

/** Active attachments on one item, oldest first. available is false before migration 0048. */
export async function loadMaintenanceItemFiles(
  db: PortalD1,
  itemId: number,
  actor: MaintenanceActor | null
): Promise<{ files: MaintenanceItemFileJson[]; available: boolean }> {
  if (!(await maintenanceItemFilesReady(db))) return { files: [], available: false };
  let rows: FileRow[];
  try {
    rows = (
      await db
        .prepare(
          `SELECT m.id, m.file_id, m.document_kind, m.uploaded_by, m.created_at,
                  f.name, f.content_type, f.size_bytes
           FROM maintenance_item_files m
           LEFT JOIN expense_files f ON f.id = m.file_id
           WHERE m.item_id = ? AND m.removed_at IS NULL
           ORDER BY m.id`
        )
        .bind(itemId)
        .all<FileRow>()
    ).results;
  } catch (error) {
    if (isMissingSchema(error)) return { files: [], available: false };
    throw error;
  }
  const files: MaintenanceItemFileJson[] = [];
  for (const row of rows) {
    if (!row.name || !row.content_type) continue;
    files.push({
      id: Number(row.id),
      fileId: Number(row.file_id),
      name: row.name,
      type: row.content_type,
      sizeBytes: Number(row.size_bytes ?? 0),
      documentKind: row.document_kind,
      uploadedAt: row.created_at,
      uploadedByUserId: Number(row.uploaded_by),
      fileUrl: `/api/portal/files/${Number(row.file_id)}`,
      canRemove: actor ? canRemoveFile(actor, Number(row.uploaded_by)) : false,
    });
  }
  return { files, available: true };
}

/** Active attachments for several items at once (owner approval list). Empty before 0048. */
export async function loadMaintenanceFilesForItems(
  db: PortalD1,
  itemIds: number[]
): Promise<Map<number, MaintenanceItemFileJson[]>> {
  const out = new Map<number, MaintenanceItemFileJson[]>();
  if (itemIds.length === 0) return out;
  if (!(await maintenanceItemFilesReady(db))) return out;
  for (const itemId of itemIds) {
    const loaded = await loadMaintenanceItemFiles(db, itemId, null);
    out.set(itemId, loaded.files);
  }
  return out;
}

function isKind(value: string): value is MaintenanceFileKind {
  return (MAINTENANCE_FILE_KINDS as readonly string[]).includes(value);
}

/**
 * POST .../maintenance/:id/files. The caller has already checked the actor may write this item.
 * Multipart: "file" (required) and "documentKind" (optional, default quote).
 */
export async function uploadMaintenanceItemFile(
  request: Request,
  db: PortalD1,
  env: PortalEnv | null,
  item: { id: number; carId: number },
  actor: MaintenanceActor
): Promise<Response> {
  if (actor.type === "connector") return json({ error: "not_found" }, 404);
  if (!(await maintenanceItemFilesReady(db))) return receiptsUnavailable("migration_pending");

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
  const fields: FieldErrors = {};
  let kind: MaintenanceFileKind = "quote";
  const rawKind = form.get("documentKind");
  if (rawKind !== null && rawKind !== "") {
    if (typeof rawKind !== "string" || !isKind(rawKind.trim())) {
      fields.documentKind = "Choose quote, invoice, statement, photo or other.";
    } else {
      kind = rawKind.trim() as MaintenanceFileKind;
    }
  }
  const part = await readReceiptPart(form.get("file"));
  if (part instanceof Response) {
    if (Object.keys(fields).length === 0) return part;
    return validationError(fields);
  }
  if (part === null) fields.file = "Choose a file to upload.";
  if (Object.keys(fields).length > 0 || part === null) return validationError(fields);

  const stored = await storeReceiptUpload(db, env ?? undefined, part, actor.userId);
  if (stored instanceof Response) return stored;
  try {
    await db
      .prepare(
        `INSERT INTO maintenance_item_files (item_id, car_id, file_id, document_kind, uploaded_by)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(item.id, item.carId, stored.stored.fileId, kind, actor.userId)
      .run();
  } catch (error) {
    await discardReceipt(db, stored.bucket, stored.stored);
    if (isMissingSchema(error)) return receiptsUnavailable("migration_pending");
    throw error;
  }
  const loaded = await loadMaintenanceItemFiles(db, item.id, actor);
  const file = loaded.files.find((f) => f.fileId === stored.stored.fileId) ?? null;
  return json({ file, files: loaded.files, filesAvailable: loaded.available }, 201);
}

/**
 * DELETE .../maintenance/:id/files/:attachmentId. Soft remove. Admin removes any attachment; a manager removes
 * only one they uploaded. The caller has already checked the actor may see this item.
 */
export async function removeMaintenanceItemFile(
  db: PortalD1,
  itemId: number,
  attachmentId: number,
  actor: MaintenanceActor
): Promise<Response> {
  if (actor.type === "connector") return json({ error: "not_found" }, 404);
  if (!(await maintenanceItemFilesReady(db))) return receiptsUnavailable("migration_pending");
  const row = await db
    .prepare(
      `SELECT id, uploaded_by FROM maintenance_item_files WHERE id = ? AND item_id = ? AND removed_at IS NULL`
    )
    .bind(attachmentId, itemId)
    .first<{ id: number; uploaded_by: number }>();
  if (!row) return json({ error: "not_found" }, 404);
  if (!canRemoveFile(actor, Number(row.uploaded_by))) return json({ error: "forbidden", reason: "not_uploader" }, 403);
  await db
    .prepare(
      `UPDATE maintenance_item_files
       SET removed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), removed_by = ?
       WHERE id = ? AND removed_at IS NULL`
    )
    .bind(actor.userId, attachmentId)
    .run();
  const loaded = await loadMaintenanceItemFiles(db, itemId, actor);
  return json({ removed: attachmentId, files: loaded.files, filesAvailable: loaded.available });
}
