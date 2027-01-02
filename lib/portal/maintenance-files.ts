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
import type { D1Prepared, PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { json, validationError } from "./http";
import type { FieldErrors } from "./validate";
import type { MaintenanceActor } from "./maintenance";
import {
  MAX_RECEIPT_REQUEST_BYTES,
  discardReceipt,
  getReceiptFile,
  isMissingSchema,
  maintenanceItemFilesReady,
  readReceiptPart,
  receiptsUnavailable,
  serveReceiptFile,
  storeReceiptUpload,
  type ReceiptType,
} from "./receipts";
import { maintenanceFileUploadLogReady, runLogged, writeLogStatement } from "./team-store";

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

export function teamMaintenanceFileUrl(itemId: number, fileId: number): string {
  return `/api/portal/team/maintenance/${itemId}/files/${fileId}`;
}

/** Team list shape: file id plus name, mime, size, uploaded_at, and a team-token download URL. */
export type TeamMaintenanceFileJson = {
  id: number;
  fileId: number;
  attachmentId: number;
  name: string;
  mime: string;
  type: ReceiptType;
  size: number;
  sizeBytes: number;
  uploaded_at: string;
  uploadedAt: string;
  documentKind: MaintenanceFileKind;
  fileUrl: string;
};

export function teamMaintenanceFileJson(itemId: number, file: MaintenanceItemFileJson): TeamMaintenanceFileJson {
  return {
    id: file.fileId,
    fileId: file.fileId,
    attachmentId: file.id,
    name: file.name,
    mime: file.type,
    type: file.type,
    size: file.sizeBytes,
    sizeBytes: file.sizeBytes,
    uploaded_at: file.uploadedAt,
    uploadedAt: file.uploadedAt,
    documentKind: file.documentKind,
    fileUrl: teamMaintenanceFileUrl(itemId, file.fileId),
  };
}

export async function loadTeamMaintenanceFiles(
  db: PortalD1,
  itemId: number
): Promise<{ files: TeamMaintenanceFileJson[]; available: boolean }> {
  const loaded = await loadMaintenanceItemFiles(db, itemId, null);
  return {
    files: loaded.files.map((file) => teamMaintenanceFileJson(itemId, file)),
    available: loaded.available,
  };
}

/** True when this file is an active attachment on the item. Soft-removed rows do not count. */
export async function maintenanceFileLinkedToItem(db: PortalD1, itemId: number, fileId: number): Promise<boolean> {
  if (!(await maintenanceItemFilesReady(db))) return false;
  try {
    const row = await db
      .prepare(
        `SELECT 1 AS ok FROM maintenance_item_files
         WHERE item_id = ? AND file_id = ? AND removed_at IS NULL LIMIT 1`
      )
      .bind(itemId, fileId)
      .first<{ ok: number }>();
    return Boolean(row);
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

/**
 * Stream one file that is linked to this maintenance item. Unlinked or unknown files are 404.
 * Callers must already have authenticated a team token.
 */
export async function streamTeamMaintenanceFile(
  env: PortalEnv,
  db: PortalD1,
  itemId: number,
  fileId: number
): Promise<Response> {
  const item = await db.prepare(`SELECT id FROM maintenance_items WHERE id = ?`).bind(itemId).first<{ id: number }>();
  if (!item) return json({ error: "not_found" }, 404);
  if (!(await maintenanceFileLinkedToItem(db, itemId, fileId))) return json({ error: "not_found" }, 404);
  let row;
  try {
    row = await getReceiptFile(db, fileId);
  } catch (error) {
    if (isMissingSchema(error)) return json({ error: "not_found" }, 404);
    throw error;
  }
  if (!row) return json({ error: "not_found" }, 404);
  return serveReceiptFile(env, row);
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

function maintenanceFileInsert(
  db: PortalD1,
  item: { id: number; carId: number },
  fileId: number,
  kind: MaintenanceFileKind,
  uploadedBy: number
): D1Prepared {
  return db
    .prepare(
      `INSERT INTO maintenance_item_files (item_id, car_id, file_id, document_kind, uploaded_by)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(item.id, item.carId, fileId, kind, uploadedBy);
}

function kindFieldName(actor: MaintenanceActor): "kind" | "documentKind" {
  return actor.type === "connector" ? "kind" : "documentKind";
}

function readKind(
  form: FormData,
  actor: MaintenanceActor,
  fields: FieldErrors
): MaintenanceFileKind {
  const field = kindFieldName(actor);
  let kind: MaintenanceFileKind = "quote";
  const rawKind = form.get(field) ?? (actor.type === "connector" ? form.get("documentKind") : null);
  if (rawKind !== null && rawKind !== "") {
    if (typeof rawKind !== "string" || !isKind(rawKind.trim())) {
      fields[field] = "Choose quote, invoice, statement, photo or other.";
    } else {
      kind = rawKind.trim() as MaintenanceFileKind;
    }
  }
  return kind;
}

function migrationPendingUpload(): Response {
  return json(
    {
      error: "conflict",
      reason: "migration_pending",
      detail: "Migration 0055 (maintenance.file_upload write-log action) is not applied yet. Nothing was saved.",
    },
    409
  );
}

/**
 * POST .../maintenance/:id/files. The caller has already checked the actor may write this item.
 * Multipart: "file" (required). Admin and manager send "documentKind"; the team connector sends
 * "kind" (documentKind is accepted as a fallback). Both default to quote.
 * Storage, MIME sniff, size cap and DB rows match the admin UI upload.
 */
export async function uploadMaintenanceItemFile(
  request: Request,
  db: PortalD1,
  env: PortalEnv | null,
  item: { id: number; carId: number },
  actor: MaintenanceActor
): Promise<Response> {
  if (!(await maintenanceItemFilesReady(db))) return receiptsUnavailable("migration_pending");
  if (actor.type === "connector" && !(await maintenanceFileUploadLogReady(db))) return migrationPendingUpload();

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
  const kind = readKind(form, actor, fields);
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
    const insert = maintenanceFileInsert(db, item, stored.stored.fileId, kind, actor.userId);
    if (actor.type === "connector") {
      await runLogged(
        db,
        insert,
        writeLogStatement(db, {
          agentName: actor.agentName,
          action: "maintenance.file_upload",
          carId: item.carId,
          entityId: stored.stored.fileId,
          before: null,
          after: {
            itemId: item.id,
            fileId: stored.stored.fileId,
            kind,
            name: part.name,
            type: part.type,
            sizeBytes: part.bytes.byteLength,
          },
        })
      );
    } else {
      await insert.run();
    }
  } catch (error) {
    await discardReceipt(db, stored.bucket, stored.stored);
    if (isMissingSchema(error)) return receiptsUnavailable("migration_pending");
    throw error;
  }
  const loaded = await loadMaintenanceItemFiles(db, item.id, actor);
  const file = loaded.files.find((f) => f.fileId === stored.stored.fileId) ?? null;
  if (actor.type === "connector") {
    const teamFiles = loaded.files.map((row) => teamMaintenanceFileJson(item.id, row));
    const teamFile = file ? teamMaintenanceFileJson(item.id, file) : null;
    return json({ file: teamFile, files: teamFiles, filesAvailable: loaded.available }, 201);
  }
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
