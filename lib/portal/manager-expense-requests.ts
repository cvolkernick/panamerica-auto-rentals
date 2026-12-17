/**
 * Manager expense requests (FE-25). A manager submits one expense for a car they manage,
 * inside that assignment window. An admin approves or declines it. Approval writes an
 * approved manager_reimbursements row (so it lands on that manager's payout-due balance)
 * and, only when the admin bills the owner, an expenses row. The manager may suggest
 * owner vs internal; the admin decides at approval.
 *
 * Declined is stored as expense_requests.status = 'rejected'. Migration 0016's check has
 * no 'declined' value. The entry decision (0017) is 'declined'. The API says "declined".
 *
 *   GET  /api/portal/manager/expense-requests
 *   POST /api/portal/manager/expense-requests          JSON, or multipart data + optional file
 *   POST /api/portal/manager/expense-requests/:id/withdraw   { version }
 *   GET  /api/portal/manager/payout-due
 *   GET  /api/portal/admin/expense-requests?source=manager&status=pending
 *   POST /api/portal/admin/expense-requests/:id/approve  { billing, version, summaryHash }
 *   POST /api/portal/admin/expense-requests/:id/decline  { version, reason? }
 *
 * Team and connector tokens never reach these routes (they are session routes). A manager
 * who is also an owner still cannot approve: approve and decline require is_admin.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { guardConflictCode } from "./car-history";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import { EXPENSE_CATEGORY_LABELS, isExpenseCategory, type ExpenseCategory } from "./expenses";
import { findManagerRole, assignmentCovers, listAssignmentsForManager, listRates, type ManagerRow } from "./managers";
import { managerPayoutDue } from "./manager-ledger";
import { managerCarWindows } from "./party-windows";
import {
  discardReceipt,
  isMissingSchema,
  MAX_RECEIPT_REQUEST_BYTES,
  readReceiptPart,
  receiptBucket,
  receiptJson,
  receiptSchemaReady,
  storeReceipt,
  type ReceiptJson,
  type ReceiptUpload,
  type StoredReceipt,
} from "./receipts";
import { expenseGuard, noteLooksLikePii } from "./team-guard";
import { summaryHash, type BatchEntry } from "./team-expense-batches";
import type { FieldErrors } from "./validate";
import { parseExpenseCreate } from "./validate";

export const MANAGER_REQUESTS_PATH = "/api/portal/manager/expense-requests";
export const MANAGER_PAYOUT_DUE_PATH = "/api/portal/manager/payout-due";
export const ADMIN_REQUESTS_PATH = "/api/portal/admin/expense-requests";

/** Categories the 0016 entry check allows. Commission is an expense category but not a request one. */
export const MANAGER_REQUEST_CATEGORIES = [
  "maintenance",
  "cleaning",
  "tolls",
  "insurance",
  "fuel",
  "registration",
  "parking",
  "supplies",
  "other",
] as const;

const DECLINE_REASON_MAX = 500;

type RequestRow = {
  id: number;
  created_at: string;
  updated_at: string;
  version: number;
  source: string;
  submitted_by_account_id: number | null;
  status: string;
  entry_count: number;
  total_cents: number;
  summary_hash: string;
  decided_by: number | null;
  decided_at: string | null;
  decline_reason: string | null;
  resubmit_of: number | null;
};

type EntryRow = {
  id: number;
  request_id: number;
  position: number;
  car_id: number;
  entry_date: string;
  category: string;
  amount_cents: number;
  note: string | null;
  billing: "owner" | "internal";
  expense_id: number | null;
  decision: string;
  decided_at: string | null;
  file_id: number | null;
  billing_suggested: number;
  file_name: string | null;
  file_type: string | null;
  file_size: number | null;
};

type CarRow = {
  id: number;
  year: number;
  make: string;
  model: string;
  color: string;
  license_plate: string;
  status: string | null;
  retired_at: string | null;
};

type Window = { startDate: string; endDate: string | null };

const REQUEST_COLUMNS = `id, created_at, updated_at, version, source, submitted_by_account_id, status,
  entry_count, total_cents, summary_hash, decided_by, decided_at, decline_reason, resubmit_of`;

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function conflict(reason: string): Response {
  return json({ error: "conflict", reason }, 409);
}

function migrationPending(): Response {
  return json(
    {
      error: "conflict",
      reason: "migration_pending",
      fields: { body: "Manager expense requests need migration 0038 (and 0016, 0017, 0018) applied." },
    },
    409
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveId(raw: string): number | null {
  if (!/^[1-9]\d{0,15}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/** API status. The database keeps 'rejected' for a decline. */
export function publicRequestStatus(status: string): string {
  return status === "rejected" ? "declined" : status;
}

export async function managerExpenseSchemaReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT request_id FROM manager_reimbursements LIMIT 1`).first();
    await db.prepare(`SELECT billing_suggested, file_id FROM expense_request_entries LIMIT 1`).first();
    return true;
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

async function receiptsAvailable(env: PortalEnv, db: PortalD1): Promise<boolean> {
  if (!receiptBucket(env)) return false;
  return receiptSchemaReady(db);
}

/** True when an expense row was posted from a request. Admin amount edits and deletes stop here. */
export async function expenseLinkedToRequest(db: PortalD1, expenseId: number): Promise<boolean> {
  try {
    const row = await db
      .prepare(`SELECT 1 AS ok FROM expense_request_entries WHERE expense_id = ? LIMIT 1`)
      .bind(expenseId)
      .first<{ ok: number }>();
    return Boolean(row);
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

/** True when this reimbursement was posted from an approved manager request. */
export async function reimbursementLinkedToRequest(db: PortalD1, managerId: number, reimbursementId: number): Promise<boolean> {
  try {
    const row = await db
      .prepare(`SELECT request_id FROM manager_reimbursements WHERE id = ? AND manager_id = ?`)
      .bind(reimbursementId, managerId)
      .first<{ request_id: number | null }>();
    return Boolean(row && row.request_id !== null && row.request_id !== undefined);
  } catch (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
}

async function windowsFor(db: PortalD1, managerId: number): Promise<Map<number, Window[]>> {
  const map = new Map<number, Window[]>();
  for (const window of await managerCarWindows(db, managerId)) {
    const list = map.get(window.carId) ?? [];
    list.push({ startDate: window.start, endDate: window.end });
    map.set(window.carId, list);
  }
  return map;
}

function dateInWindows(windows: Window[], date: string): boolean {
  return windows.some((w) => assignmentCovers({ start_date: w.startDate, end_date: w.endDate }, date));
}

async function loadCar(db: PortalD1, carId: number): Promise<CarRow | null> {
  try {
    return await db
      .prepare(
        `SELECT id, year, make, model, color, license_plate, status, retired_at FROM cars WHERE id = ?`
      )
      .bind(carId)
      .first<CarRow>();
  } catch (error) {
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    const row = await db
      .prepare(`SELECT id, year, make, model, color, license_plate FROM cars WHERE id = ?`)
      .bind(carId)
      .first<Omit<CarRow, "status" | "retired_at">>();
    return row ? { ...row, status: null, retired_at: null } : null;
  }
}

function carJson(row: CarRow) {
  return {
    id: Number(row.id),
    year: Number(row.year),
    make: row.make,
    model: row.model,
    color: row.color,
    licensePlate: row.license_plate,
  };
}

function plateOrNull(plate: string): string | null {
  const text = plate.trim();
  if (text.length < 1 || text.length > 12) return null;
  return text;
}

function reimbursementDescription(category: string, entryDate: string, note: string | null): string {
  const label = isExpenseCategory(category) ? EXPENSE_CATEGORY_LABELS[category] : category;
  const base = `${label} · expense date ${entryDate}`;
  const text = note ? `${base} · ${note}` : base;
  return text.length <= 200 ? text : text.slice(0, 200);
}

async function loadRequest(db: PortalD1, id: number): Promise<RequestRow | null> {
  return db.prepare(`SELECT ${REQUEST_COLUMNS} FROM expense_requests WHERE id = ?`).bind(id).first<RequestRow>();
}

async function loadEntry(db: PortalD1, requestId: number): Promise<EntryRow | null> {
  return db
    .prepare(
      `SELECT e.id, e.request_id, e.position, e.car_id, e.entry_date, e.category, e.amount_cents, e.note,
              e.billing, e.expense_id, e.decision, e.decided_at, e.file_id, e.billing_suggested,
              f.name AS file_name, f.content_type AS file_type, f.size_bytes AS file_size
         FROM expense_request_entries e
         LEFT JOIN expense_files f ON f.id = e.file_id
        WHERE e.request_id = ? AND e.position = 1`
    )
    .bind(requestId)
    .first<EntryRow>();
}

function entryReceipt(entry: EntryRow): ReceiptJson | null {
  return receiptJson({
    file_id: entry.file_id,
    file_name: entry.file_name,
    file_type: entry.file_type,
    file_size: entry.file_size,
  });
}

function entryAsBatch(entry: EntryRow): BatchEntry {
  return {
    carId: Number(entry.car_id),
    entryDate: entry.entry_date,
    category: entry.category as ExpenseCategory,
    amountCents: Number(entry.amount_cents),
    note: entry.note,
  };
}

async function childState(db: PortalD1, requestId: number): Promise<{ latest: { id: number; status: string } | null; blocksResubmit: boolean }> {
  const rows = await db
    .prepare(
      `SELECT id, status FROM expense_requests
        WHERE resubmit_of = ? AND source = 'manager'
        ORDER BY id DESC`
    )
    .bind(requestId)
    .all<{ id: number; status: string }>();
  const latest = rows.results[0] ? { id: Number(rows.results[0].id), status: publicRequestStatus(rows.results[0].status) } : null;
  const blocksResubmit = rows.results.some((row) => row.status === "pending" || row.status === "approved");
  return { latest, blocksResubmit };
}

async function requestJson(
  db: PortalD1,
  row: RequestRow,
  entry: EntryRow,
  car: CarRow,
  extras: { managerName?: string } = {}
) {
  const child = await childState(db, Number(row.id));
  const status = publicRequestStatus(row.status);
  const suggested = Number(entry.billing_suggested) === 1 ? entry.billing : null;
  return {
    id: Number(row.id),
    version: Number(row.version),
    status,
    summaryHash: row.summary_hash,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    declineReason: row.decline_reason,
    resubmitOf: row.resubmit_of === null ? null : Number(row.resubmit_of),
    resubmittedAs: child.latest,
    canWithdraw: status === "pending",
    canResubmit: status === "declined" && !child.blocksResubmit,
    car: carJson(car),
    entryDate: entry.entry_date,
    category: entry.category,
    amountCents: Number(entry.amount_cents),
    note: entry.note,
    billingSuggestion: suggested,
    billing: status === "approved" ? entry.billing : null,
    expenseId: entry.expense_id === null ? null : Number(entry.expense_id),
    receipt: entryReceipt(entry),
    ...(extras.managerName ? { managerName: extras.managerName } : {}),
  };
}

async function managerName(db: PortalD1, accountId: number): Promise<string> {
  const row = await db
    .prepare(`SELECT name FROM managers WHERE account_id = ?`)
    .bind(accountId)
    .first<{ name: string }>();
  return row?.name ?? "Manager";
}

type SubmitBody = {
  carId: number;
  entryDate: string;
  category: ExpenseCategory;
  amountCents: number;
  note: string | null;
  billing: "owner" | "internal" | null;
  resubmitOf: number | null;
};

function parseSubmit(body: unknown): { ok: true; value: SubmitBody } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  const allowed = new Set(["carId", "entryDate", "category", "amountCents", "note", "billing", "resubmitOf"]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) fields[key] = "Not a field a request can set.";
  const carId = typeof body.carId === "number" && Number.isSafeInteger(body.carId) && body.carId > 0 ? body.carId : null;
  if (carId === null) fields.carId = "Choose a car you manage.";
  let resubmitOf: number | null = null;
  if ("resubmitOf" in body && body.resubmitOf !== null) {
    if (typeof body.resubmitOf !== "number" || !Number.isSafeInteger(body.resubmitOf) || body.resubmitOf <= 0) {
      fields.resubmitOf = "Use the declined request's id.";
    } else resubmitOf = body.resubmitOf;
  }
  let billing: "owner" | "internal" | null = null;
  if ("billing" in body && body.billing !== null) {
    if (body.billing !== "owner" && body.billing !== "internal") fields.billing = "Suggest owner or internal, or leave it unset.";
    else billing = body.billing;
  }
  const parsed = parseExpenseCreate({
    entryDate: body.entryDate,
    category: body.category,
    amountCents: body.amountCents,
    ...("note" in body ? { note: body.note } : {}),
  });
  if (!parsed.ok) {
    for (const [key, message] of Object.entries(parsed.fields)) fields[key] = message;
  } else if (!(MANAGER_REQUEST_CATEGORIES as readonly string[]).includes(parsed.value.category)) {
    fields.category = "Choose a category.";
  } else {
    const guard = expenseGuard(parsed.value);
    if (guard) for (const [key, message] of Object.entries(guard)) fields[key] = message;
  }
  if (Object.keys(fields).length > 0 || !parsed.ok || carId === null) return { ok: false, fields };
  return {
    ok: true,
    value: { carId, resubmitOf, billing, ...parsed.value },
  };
}

async function readSubmit(request: Request): Promise<{ ok: true; value: SubmitBody; file: ReceiptUpload | null; fileAttached: boolean } | { ok: false; response: Response }> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("multipart/form-data")) {
    const body = await readJson(request);
    if (!body.ok) return { ok: false, response: body.response };
    const parsed = parseSubmit(body.value);
    if (!parsed.ok) return { ok: false, response: validationError(parsed.fields) };
    return { ok: true, value: parsed.value, file: null, fileAttached: false };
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
  const parsed = parseSubmit(body);
  if (!parsed.ok) return { ok: false, response: validationError(parsed.fields) };
  const rawFile = form.get("file");
  const fileAttached = rawFile instanceof File ? rawFile.size > 0 : typeof rawFile === "string" && rawFile.trim() !== "";
  return { ok: true, value: parsed.value, file: null, fileAttached, ...(fileAttached ? { rawFile } : {}) } as {
    ok: true;
    value: SubmitBody;
    file: ReceiptUpload | null;
    fileAttached: boolean;
    rawFile?: FormDataEntryValue;
  };
}

async function acceptFile(raw: FormDataEntryValue | null, uploadsOn: boolean): Promise<ReceiptUpload | null | Response> {
  if (!uploadsOn) return null;
  return readReceiptPart(raw);
}

type ReadSubmit = Awaited<ReturnType<typeof readSubmit>>;

async function fileFromSubmit(read: Extract<ReadSubmit, { ok: true }>, uploadsOn: boolean): Promise<ReceiptUpload | null | Response> {
  if (!read.fileAttached) return null;
  if (!uploadsOn) return null;
  const raw = "rawFile" in read ? (read as { rawFile?: FormDataEntryValue }).rawFile ?? null : null;
  return acceptFile(raw ?? null, true);
}

function receiptNotice(attached: boolean, stored: boolean, carried: boolean): string | null {
  if (!attached || stored) return null;
  if (carried) return "Receipt uploads aren't switched on yet. The earlier receipt was kept.";
  return "Receipt uploads aren't switched on yet. The request was saved without the file.";
}

export function isManagerExpensePath(path: string): boolean {
  return (
    path === MANAGER_REQUESTS_PATH ||
    path === MANAGER_PAYOUT_DUE_PATH ||
    /^\/api\/portal\/manager\/expense-requests\/[1-9]\d{0,15}\/withdraw$/.test(path)
  );
}

export async function routeManagerExpenses(
  request: Request,
  db: PortalD1,
  env: PortalEnv,
  path: string,
  method: string,
  accountId: number,
  manager: ManagerRow
): Promise<Response> {
  try {
    if (path === MANAGER_PAYOUT_DUE_PATH) {
      if (method !== "GET" && method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      const [rates, assignments] = await Promise.all([
        listRates(db, Number(manager.id)),
        listAssignmentsForManager(db, Number(manager.id)),
      ]);
      return json(await managerPayoutDue(db, manager, rates, assignments));
    }
    if (!(await managerExpenseSchemaReady(db))) return migrationPending();
    if (path === MANAGER_REQUESTS_PATH) {
      if (method === "GET" || method === "HEAD") return listOwn(db, env, accountId);
      if (method === "POST") return submit(request, db, env, accountId, Number(manager.id));
      return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    }
    const withdraw = /^\/api\/portal\/manager\/expense-requests\/([1-9]\d{0,15})\/withdraw$/.exec(path);
    if (!withdraw) return notFound();
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const id = parsePositiveId(withdraw[1]);
    if (id === null) return notFound();
    return withdrawRequest(request, db, id, accountId);
  } catch (error) {
    if (isMissingSchema(error)) return migrationPending();
    const code = guardConflictCode(error);
    if (code) return conflict(code);
    throw error;
  }
}

async function listOwn(db: PortalD1, env: PortalEnv, accountId: number): Promise<Response> {
  const rows = await db
    .prepare(
      `SELECT ${REQUEST_COLUMNS} FROM expense_requests
        WHERE source = 'manager' AND submitted_by_account_id = ?
        ORDER BY id DESC`
    )
    .bind(accountId)
    .all<RequestRow>();
  const requests = [];
  for (const row of rows.results) {
    const entry = await loadEntry(db, Number(row.id));
    if (!entry) continue;
    const car = await loadCar(db, Number(entry.car_id));
    if (!car) continue;
    requests.push(await requestJson(db, row, entry, car));
  }
  return json({ requests, receiptsAvailable: await receiptsAvailable(env, db) });
}

async function submit(request: Request, db: PortalD1, env: PortalEnv, accountId: number, managerId: number): Promise<Response> {
  const read = await readSubmit(request);
  if (!read.ok) return read.response;
  const uploadsOn = await receiptsAvailable(env, db);
  const file = await fileFromSubmit(read, uploadsOn);
  if (file instanceof Response) return file;
  const today = todayEastern();
  if (read.value.entryDate > today) {
    return validationError({ entryDate: "Use today or an earlier date." });
  }
  const windows = (await windowsFor(db, managerId)).get(read.value.carId);
  if (!windows || windows.length === 0) return notFound();
  if (!dateInWindows(windows, read.value.entryDate)) {
    return validationError({ entryDate: "That date is outside your dates on this car." });
  }
  const car = await loadCar(db, read.value.carId);
  if (!car) return notFound();
  if (car.retired_at && read.value.entryDate >= car.retired_at) {
    return validationError({ entryDate: "That car was retired on this date." });
  }

  let carriedFileId: number | null = null;
  if (read.value.resubmitOf !== null) {
    const parent = await loadRequest(db, read.value.resubmitOf);
    if (!parent || parent.source !== "manager" || Number(parent.submitted_by_account_id) !== accountId) return notFound();
    if (parent.status !== "rejected") return conflict("not_declined");
    const child = await childState(db, read.value.resubmitOf);
    if (child.blocksResubmit) return conflict("resubmit_open");
    if (!file) {
      const parentEntry = await loadEntry(db, read.value.resubmitOf);
      carriedFileId = parentEntry?.file_id ?? null;
    }
  }

  const hash = await summaryHash([
    {
      carId: read.value.carId,
      entryDate: read.value.entryDate,
      category: read.value.category,
      amountCents: read.value.amountCents,
      note: read.value.note,
    },
  ]);

  let stored: StoredReceipt | null = null;
  const bucket = receiptBucket(env);
  if (file && bucket) {
    try {
      stored = await storeReceipt(db, bucket, file, accountId);
    } catch (error) {
      if (isMissingSchema(error)) {
        return json({
          error: "conflict",
          reason: "migration_pending",
          fields: { file: "Receipt storage is not set up yet. Submit again without a file." },
        }, 409);
      }
      throw error;
    }
  }
  const fileId = stored?.fileId ?? carriedFileId;
  const suggested = read.value.billing !== null;
  const billing = read.value.billing ?? "owner";
  try {
    if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");
    const results = (await db.batch([
      db
        .prepare(
          `INSERT INTO expense_requests
             (source, submitted_by_account_id, status, entry_count, total_cents, summary_hash, resubmit_of)
           VALUES ('manager', ?, 'pending', 1, ?, ?, ?)`
        )
        .bind(accountId, read.value.amountCents, hash, read.value.resubmitOf),
      db
        .prepare(
          `INSERT INTO expense_request_entries
             (request_id, position, car_id, entry_date, category, amount_cents, note, billing, file_id, billing_suggested)
           VALUES (last_insert_rowid(), 1, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          read.value.carId,
          read.value.entryDate,
          read.value.category,
          read.value.amountCents,
          read.value.note,
          billing,
          fileId,
          suggested ? 1 : 0
        ),
    ])) as { meta?: { last_row_id?: number } }[];
    const id = Number(results[0]?.meta?.last_row_id);
    const row = await loadRequest(db, id);
    const entry = row ? await loadEntry(db, id) : null;
    if (!row || !entry) return json({ error: "server_error" }, 500);
    return json(
      {
        request: await requestJson(db, row, entry, car),
        receiptNotice: receiptNotice(read.fileAttached, Boolean(stored), carriedFileId !== null && !stored),
        receiptsAvailable: uploadsOn,
      },
      201
    );
  } catch (error) {
    if (stored && bucket) await discardReceipt(db, bucket, stored);
    if (isMissingSchema(error)) return migrationPending();
    throw error;
  }
}

function parseVersion(body: unknown, extra: string[]): { ok: true; version: number; rest: Record<string, unknown> } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  const allowed = new Set(["version", ...extra]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) fields[key] = "Not a field this action can set.";
  const version = body.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    fields.version = "Send the version shown for this request.";
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, version: version as number, rest: body };
}

async function withdrawRequest(request: Request, db: PortalD1, id: number, accountId: number): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseVersion(body.value, []);
  if (!parsed.ok) return validationError(parsed.fields);
  const existing = await loadRequest(db, id);
  if (!existing || existing.source !== "manager" || Number(existing.submitted_by_account_id) !== accountId) return notFound();
  if (existing.status !== "pending") return conflict("already_decided");
  if (Number(existing.version) !== parsed.version) return conflict("stale_version");
  const iso = new Date().toISOString();
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");
  const results = (await db.batch([
    db
      .prepare(
        `UPDATE expense_requests
           SET status = 'withdrawn', version = version + 1, updated_at = ?
         WHERE id = ? AND source = 'manager' AND submitted_by_account_id = ? AND status = 'pending' AND version = ?`
      )
      .bind(iso, id, accountId, parsed.version),
  ])) as { meta?: { changes?: number } }[];
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) return reloadConflict(db, id);
  const row = await loadRequest(db, id);
  const entry = row ? await loadEntry(db, id) : null;
  const car = entry ? await loadCar(db, Number(entry.car_id)) : null;
  if (!row || !entry || !car) return json({ error: "server_error" }, 500);
  return json({ request: await requestJson(db, row, entry, car) });
}

async function reloadConflict(db: PortalD1, id: number): Promise<Response> {
  const row = await loadRequest(db, id);
  if (!row || row.source !== "manager") return notFound();
  if (row.status === "withdrawn") return conflict("withdrawn");
  if (row.status === "approved") return conflict("already_decided");
  if (row.status === "rejected") return conflict("already_decided");
  if (row.status === "pending") return conflict("stale_version");
  return conflict("already_decided");
}

export async function routeAdminExpenseRequests(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  if (path !== ADMIN_REQUESTS_PATH && !path.startsWith(`${ADMIN_REQUESTS_PATH}/`)) return null;
  try {
    if (!(await managerExpenseSchemaReady(db))) return migrationPending();
    if (path === ADMIN_REQUESTS_PATH) {
      if (method !== "GET" && method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      return listAdmin(request, db);
    }
    const match = /^\/api\/portal\/admin\/expense-requests\/([1-9]\d{0,15})\/(approve|decline)$/.exec(path);
    if (!match) return notFound();
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const id = parsePositiveId(match[1]);
    if (id === null) return notFound();
    return match[2] === "approve" ? approve(request, db, id, actorId) : decline(request, db, id, actorId);
  } catch (error) {
    if (isMissingSchema(error)) return migrationPending();
    const code = guardConflictCode(error);
    if (code) return conflict(code);
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed/i.test(message)) return conflict("already_decided");
    throw error;
  }
}

async function pendingCount(db: PortalD1): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM expense_requests WHERE source = 'manager' AND status = 'pending'`)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function listAdmin(request: Request, db: PortalD1): Promise<Response> {
  const url = new URL(request.url);
  const source = url.searchParams.get("source") ?? "manager";
  if (source !== "manager" && source !== "all" && source !== "agent") {
    return validationError({ source: "Use all, agent, or manager." });
  }
  const status = url.searchParams.get("status") ?? "pending";
  if (status !== "pending") return validationError({ status: "The queue shows pending requests." });
  const count = await pendingCount(db);
  if (url.searchParams.get("countOnly") === "1") return json({ pendingCount: count });
  if (source === "agent") return json({ requests: [], pendingCount: count });
  const rows = await db
    .prepare(
      `SELECT ${REQUEST_COLUMNS} FROM expense_requests
        WHERE source = 'manager' AND status = 'pending'
        ORDER BY id DESC`
    )
    .all<RequestRow>();
  const requests = [];
  for (const row of rows.results) {
    const entry = await loadEntry(db, Number(row.id));
    if (!entry || row.submitted_by_account_id === null) continue;
    const car = await loadCar(db, Number(entry.car_id));
    if (!car) continue;
    requests.push(
      await requestJson(db, row, entry, car, { managerName: await managerName(db, Number(row.submitted_by_account_id)) })
    );
  }
  return json({ requests, pendingCount: count });
}

async function approve(request: Request, db: PortalD1, id: number, actorId: number): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseVersion(body.value, ["billing", "summaryHash"]);
  if (!parsed.ok) return validationError(parsed.fields);
  const billing = parsed.rest.billing;
  const summary = parsed.rest.summaryHash;
  const fields: FieldErrors = {};
  if (billing !== "owner" && billing !== "internal") fields.billing = "Choose owner or internal.";
  if (typeof summary !== "string" || !/^[0-9a-f]{64}$/.test(summary)) fields.summaryHash = "Send the summaryHash shown for this request.";
  if (Object.keys(fields).length > 0) return validationError(fields);

  const existing = await loadRequest(db, id);
  if (!existing || existing.source !== "manager") return notFound();
  if (existing.status === "approved") return alreadyApproved(db, existing);
  if (existing.status === "withdrawn") return conflict("withdrawn");
  if (existing.status !== "pending") return conflict("already_decided");
  if (Number(existing.version) !== parsed.version) return conflict("stale_version");
  if (summary !== existing.summary_hash) return conflict("hash_mismatch");
  const entry = await loadEntry(db, id);
  if (!entry) return notFound();
  if (!isExpenseCategory(entry.category)) return conflict("hash_mismatch");
  const recomputed = await summaryHash([entryAsBatch(entry)]);
  if (recomputed !== existing.summary_hash) return conflict("hash_mismatch");
  if (existing.submitted_by_account_id === null) return conflict("manager_missing");
  const manager = await findManagerRole(db, Number(existing.submitted_by_account_id));
  if (!manager) return conflict("manager_missing");
  const car = await loadCar(db, Number(entry.car_id));
  if (!car) return conflict("car_missing");

  const iso = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const payDate = todayEastern();
  const description = reimbursementDescription(entry.category, entry.entry_date, entry.note);
  const statements: D1Prepared[] = [
    db
      .prepare(
        `UPDATE expense_requests
           SET status = 'approved', version = version + 1, decided_by = ?, decided_at = ?,
               updated_at = ?, commit_nonce = ?
         WHERE id = ? AND source = 'manager' AND status = 'pending' AND version = ? AND summary_hash = ?`
      )
      .bind(actorId, iso, iso, nonce, id, parsed.version, existing.summary_hash),
  ];
  if (billing === "owner") {
    statements.push(
      db
        .prepare(
          `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by, file_id)
           SELECT car_id, entry_date, category, amount_cents, note, ?, file_id
             FROM expense_request_entries
            WHERE request_id = ? AND position = 1
              AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND commit_nonce = ?)`
        )
        .bind(actorId, id, id, nonce),
      db
        .prepare(
          `UPDATE expense_request_entries
             SET expense_id = last_insert_rowid(), billing = ?, decision = 'approved', decided_at = ?
           WHERE request_id = ? AND position = 1
             AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND commit_nonce = ?)`
        )
        .bind(billing, iso, id, id, nonce)
    );
  } else {
    statements.push(
      db
        .prepare(
          `UPDATE expense_request_entries
             SET billing = ?, decision = 'approved', decided_at = ?
           WHERE request_id = ? AND position = 1
             AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND commit_nonce = ?)`
        )
        .bind(billing, iso, id, id, nonce)
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO manager_reimbursements
           (manager_id, plate, date, amount_cents, description, status, created_by, request_id)
         SELECT ?, ?, ?, amount_cents, ?, 'approved', ?, request_id
           FROM expense_request_entries
          WHERE request_id = ? AND position = 1
            AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND commit_nonce = ?)`
      )
      .bind(Number(manager.id), plateOrNull(car.license_plate), payDate, description, actorId, id, id, nonce)
  );
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");
  let results: { meta?: { changes?: number } }[];
  try {
    results = (await db.batch(statements)) as { meta?: { changes?: number } }[];
  } catch (error) {
    const code = guardConflictCode(error);
    if (code) return conflict(code);
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed/i.test(message)) {
      const again = await loadRequest(db, id);
      if (again?.status === "approved") return alreadyApproved(db, again);
      return conflict("already_decided");
    }
    throw error;
  }
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    const again = await loadRequest(db, id);
    if (again?.status === "approved") return alreadyApproved(db, again);
    return reloadConflict(db, id);
  }
  const row = await loadRequest(db, id);
  const saved = row ? await loadEntry(db, id) : null;
  if (!row || !saved) return json({ error: "server_error" }, 500);
  return json({
    request: await requestJson(db, row, saved, car, { managerName: manager.name }),
    alreadyApproved: false,
  });
}

async function alreadyApproved(db: PortalD1, row: RequestRow): Promise<Response> {
  const entry = await loadEntry(db, Number(row.id));
  const car = entry ? await loadCar(db, Number(entry.car_id)) : null;
  if (!entry || !car || row.submitted_by_account_id === null) return json({ error: "server_error" }, 500);
  return json({
    request: await requestJson(db, row, entry, car, { managerName: await managerName(db, Number(row.submitted_by_account_id)) }),
    alreadyApproved: true,
  });
}

async function decline(request: Request, db: PortalD1, id: number, actorId: number): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseVersion(body.value, ["reason"]);
  if (!parsed.ok) return validationError(parsed.fields);
  let reason: string | null = null;
  if ("reason" in parsed.rest && parsed.rest.reason !== null && parsed.rest.reason !== undefined && parsed.rest.reason !== "") {
    if (typeof parsed.rest.reason !== "string") return validationError({ reason: "Enter text." });
    reason = parsed.rest.reason.trim().replace(/\s+/g, " ");
    if (!reason) reason = null;
    else if (/[\u0000-\u001F]/.test(reason) || reason.length > DECLINE_REASON_MAX) {
      return validationError({ reason: `Use ${DECLINE_REASON_MAX} characters or fewer.` });
    } else if (noteLooksLikePii(reason)) {
      return validationError({ reason: "Leave out emails and phone numbers." });
    }
  }
  const existing = await loadRequest(db, id);
  if (!existing || existing.source !== "manager") return notFound();
  if (existing.status === "withdrawn") return conflict("withdrawn");
  if (existing.status !== "pending") return conflict("already_decided");
  if (Number(existing.version) !== parsed.version) return conflict("stale_version");
  const iso = new Date().toISOString();
  const nextVersion = parsed.version + 1;
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");
  const results = (await db.batch([
    db
      .prepare(
        `UPDATE expense_requests
           SET status = 'rejected', version = version + 1, decided_by = ?, decided_at = ?,
               decline_reason = ?, updated_at = ?
         WHERE id = ? AND source = 'manager' AND status = 'pending' AND version = ?`
      )
      .bind(actorId, iso, reason, iso, id, parsed.version),
    db
      .prepare(
        `UPDATE expense_request_entries
           SET decision = 'declined', decided_at = ?
         WHERE request_id = ? AND position = 1
           AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND status = 'rejected' AND version = ?)`
      )
      .bind(iso, id, id, nextVersion),
  ])) as { meta?: { changes?: number } }[];
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) return reloadConflict(db, id);
  const row = await loadRequest(db, id);
  const entry = row ? await loadEntry(db, id) : null;
  const car = entry ? await loadCar(db, Number(entry.car_id)) : null;
  if (!row || !entry || !car || row.submitted_by_account_id === null) return json({ error: "server_error" }, 500);
  return json({
    request: await requestJson(db, row, entry, car, { managerName: await managerName(db, Number(row.submitted_by_account_id)) }),
  });
}
