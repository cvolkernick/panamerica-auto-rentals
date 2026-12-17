import { ownerCarArchive } from "./car-archive";
import { getCarById, getOwnerById, listOwnedCars } from "./db";
import { payoutAnchorCar, payoutLedgerStartErrors } from "./owner-payouts";
import { getOwnerVisibleCar, listOwnerVisibleCars } from "./owner-visible-cars";
import type { PortalEnv } from "./env";
import { releaseReceiptForEnv } from "./receipt-cleanup";
import { ownerExpenseView, ownerFleetStatementView, ownerReportView, ownerStatementView } from "./owner-redact";
import type { PortalD1 } from "./d1";
import { validationError, json, readJson } from "./http";
import { currentMonthEastern, monthBounds, todayEastern } from "./ledger";
import { ledgerStartGuard } from "./ledger-start";
import { expenseLinkedToRequest } from "./manager-expense-requests";
import {
  assignImportLine,
  carMoneyReport,
  commitTripImport,
  deleteExpense,
  discardImportLine,
  discardTripImport,
  expenseWithReceiptJson,
  getExpense,
  importReviewPayload,
  insertExpense,
  setExpenseFile,
  listExpenses,
  listTripImports,
  skipImportLine,
  updateExpense,
  type ExpenseRow,
} from "./money-store";
import {
  discardReceipt,
  isMissingSchema,
  MAX_RECEIPT_REQUEST_BYTES,
  readReceiptPart,
  receiptBucket,
  receiptSchemaReady,
  receiptsUnavailable,
  storeReceipt,
  type ReceiptBucket,
  type ReceiptUpload,
  type StoredReceipt,
} from "./receipts";
import { createImportPreview } from "./import/service";
import { reapplyParkedWheelbase } from "./import-reapply";
import { parseLockRequest, planOrApplyLock } from "./statement-lock-admin";
import { SHORT_BALANCE_FLAG_DAYS, wheelbaseReconciliation } from "./reconcile";
import type { CsvFile, ImportUpload } from "./import/types";
import {
  carStatement,
  deletePayout,
  fleetStatement,
  getOwnerPayout,
  getPayout,
  insertPayout,
  ownerPayoutJson,
} from "./statement-store";
import type { CarRow } from "./db";
import {
  parseExpenseCreate,
  parseExpensePatch,
  parseLedgerMonth,
  parsePayoutCreate,
  type ExpenseWrite,
} from "./validate";

const MAX_CSV_BYTES = 5 * 1024 * 1024;

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) return null;
  return id;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function cleanPlatform(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  return text || null;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

async function csvPart(value: FormDataEntryValue | null): Promise<CsvFile | null | Response> {
  if (value === null) return null;
  if (typeof value === "string") {
    if (!value.trim()) return null;
    if (byteLength(value) > MAX_CSV_BYTES) return json({ error: "file_too_large" }, 413);
    return { filename: "upload.csv", text: value, bytes: byteLength(value) };
  }
  if (value.size === 0) return null;
  if (value.size > MAX_CSV_BYTES) return json({ error: "file_too_large" }, 413);
  const text = decodeUtf8(new Uint8Array(await value.arrayBuffer()));
  if (text === null) return validationError({ file: "The file must be UTF-8 CSV." });
  return { filename: value.name || "upload.csv", text, bytes: value.size };
}

function isResponse(value: CsvFile | null | Response): value is Response {
  return value instanceof Response;
}

export async function readImportUpload(
  request: Request
): Promise<{ ok: true; upload: ImportUpload } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_CSV_BYTES) {
    return { ok: false, response: json({ error: "file_too_large" }, 413) };
  }
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const url = new URL(request.url);
  if (contentType.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return { ok: false, response: validationError({ file: "Could not read that upload." }) };
    }
    const file = await csvPart(form.get("file"));
    if (isResponse(file)) return { ok: false, response: file };
    const reservations = await csvPart(form.get("reservations"));
    if (isResponse(reservations)) return { ok: false, response: reservations };
    const transactions = await csvPart(form.get("transactions"));
    if (isResponse(transactions)) return { ok: false, response: transactions };
    const size = [file, reservations, transactions].reduce((sum, part) => sum + (part?.bytes ?? 0), 0);
    if (size > MAX_CSV_BYTES) return { ok: false, response: json({ error: "file_too_large" }, 413) };
    return {
      ok: true,
      upload: {
        platform: cleanPlatform(form.get("platform")) ?? cleanPlatform(url.searchParams.get("platform")),
        file,
        reservations,
        transactions,
      },
    };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: validationError({ file: "Could not read that upload." }) };
  }
  if (byteLength(text) > MAX_CSV_BYTES) {
    return { ok: false, response: json({ error: "file_too_large" }, 413) };
  }
  if (contentType.includes("application/json")) {
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, response: json({ error: "invalid_json" }, 400) };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, response: validationError({ body: "Expected an object." }) };
    }
    const record = body as Record<string, unknown>;
    const fileText = typeof record.csv === "string" ? record.csv : null;
    const reservationsText = typeof record.reservations === "string" ? record.reservations : null;
    const transactionsText = typeof record.transactions === "string" ? record.transactions : null;
    return {
      ok: true,
      upload: {
        platform: cleanPlatform(record.platform),
        file: fileText
          ? {
              filename: typeof record.filename === "string" ? record.filename : "upload.csv",
              text: fileText,
              bytes: byteLength(fileText),
            }
          : null,
        reservations: reservationsText
          ? {
              filename:
                typeof record.reservationsFilename === "string"
                  ? record.reservationsFilename
                  : "reservations.csv",
              text: reservationsText,
              bytes: byteLength(reservationsText),
            }
          : null,
        transactions: transactionsText
          ? {
              filename:
                typeof record.transactionsFilename === "string"
                  ? record.transactionsFilename
                  : "transactions.csv",
              text: transactionsText,
              bytes: byteLength(transactionsText),
            }
          : null,
      },
    };
  }
  if (!text.trim()) return { ok: false, response: validationError({ file: "Choose a CSV to import." }) };
  const disposition = request.headers.get("content-disposition");
  const named = disposition ? /filename="?([^";]+)"?/i.exec(disposition)?.[1] : null;
  return {
    ok: true,
    upload: {
      platform: cleanPlatform(url.searchParams.get("platform")),
      file: {
        filename: named || url.searchParams.get("filename") || "upload.csv",
        text,
        bytes: byteLength(text),
      },
      reservations: null,
      transactions: null,
    },
  };
}

function expenseWriteFromRow(row: ExpenseRow, patch: Partial<ExpenseWrite>): ExpenseWrite {
  return {
    entryDate: patch.entryDate ?? row.entry_date,
    category: patch.category ?? row.category,
    amountCents: patch.amountCents ?? Number(row.amount_cents),
    note: patch.note !== undefined ? patch.note : row.note,
  };
}

async function expenseConstraint(error: unknown, db: PortalD1, carId: number): Promise<Response | null> {
  const message = error instanceof Error ? error.message : String(error);
  if (/FOREIGN KEY constraint failed/i.test(message)) {
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    return json({ error: "conflict", reason: "foreign_key" }, 409);
  }
  if (/CHECK constraint failed/i.test(message)) {
    return validationError({ body: "That expense is not valid." });
  }
  return null;
}

export async function routeOwnerMoney(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  ownerId: number
): Promise<Response | null> {
  // Reads only (A1b): current and past owners alike, each capped to their own window through the
  // ownerViewDb() binding. A past owner, or the last owner of a retired car, reads read-only.
  const reportMatch = path.match(/^\/api\/portal\/cars\/([1-9]\d*)\/report$/);
  if (reportMatch) {
    if (method !== "GET") return notFound();
    const id = parsePathId(reportMatch[1]);
    if (id === null) return notFound();
    const car = await getOwnerVisibleCar(db, id, ownerId);
    if (!car) return notFound();
    return reportResponse(request, db, id, undefined, true);
  }
  if (path === "/api/portal/fleet/statement") {
    if (method !== "GET") return notFound();
    return fleetResponse(request, db, await listOwnerVisibleCars(db, ownerId), ownerId, true);
  }
  const statementMatch = path.match(/^\/api\/portal\/cars\/([1-9]\d*)\/statement$/);
  if (statementMatch) {
    if (method !== "GET") return notFound();
    const id = parsePathId(statementMatch[1]);
    if (id === null) return notFound();
    const car = await getOwnerVisibleCar(db, id, ownerId);
    if (!car) return notFound();
    return statementResponse(request, db, car, true);
  }
  // Car history B: the owner's own archive of this car, inside their window, owner allowlists only.
  const archiveMatch = path.match(/^\/api\/portal\/cars\/([1-9]\d*)\/archive$/);
  if (archiveMatch) {
    if (method !== "GET") return notFound();
    const id = parsePathId(archiveMatch[1]);
    if (id === null) return notFound();
    return ownerCarArchive(request, db, id, ownerId);
  }
  const expenseMatch = path.match(/^\/api\/portal\/cars\/([1-9]\d*)\/expenses$/);
  if (expenseMatch) {
    if (method !== "GET") return notFound();
    const id = parsePathId(expenseMatch[1]);
    if (id === null) return notFound();
    const car = await getOwnerVisibleCar(db, id, ownerId);
    if (!car) return notFound();
    return expenseListResponse(request, db, id, true);
  }
  return null;
}

async function reportResponse(
  request: Request,
  db: PortalD1,
  carId: number,
  receiptsEnabled?: boolean,
  forOwner = false
): Promise<Response> {
  const monthRaw = new URL(request.url).searchParams.get("month");
  const month = parseLedgerMonth(monthRaw);
  if (!month.ok) return validationError(month.fields);
  const selected = month.value ?? currentMonthEastern();
  const report = await carMoneyReport(db, carId, selected, monthBounds(selected));
  if (forOwner) return json(ownerReportView(report));
  // Admin only: tells the expense form whether file upload is switched on (bucket bound and 0018 applied).
  return json(receiptsEnabled === undefined ? report : { ...report, receiptsEnabled });
}

async function statementResponse(request: Request, db: PortalD1, car: CarRow, forOwner = false): Promise<Response> {
  const monthRaw = new URL(request.url).searchParams.get("month");
  const month = parseLedgerMonth(monthRaw);
  if (!month.ok) return validationError(month.fields);
  const current = currentMonthEastern();
  const data = await carStatement(db, car, month.value ?? current, current);
  return json(forOwner ? ownerStatementView(data) : data);
}

async function fleetResponse(
  request: Request,
  db: PortalD1,
  cars: CarRow[],
  ownerId: number,
  forOwner = false
): Promise<Response> {
  const month = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
  if (!month.ok) return validationError(month.fields);
  const current = currentMonthEastern();
  const data = await fleetStatement(db, cars, month.value ?? current, current, ownerId);
  return json(forOwner ? ownerFleetStatementView(data) : data);
}

/**
 * Payouts are made once per owner for all their cars. A new owner-level payout is stored on the owner's
 * lowest-id car (car_id is NOT NULL) and, since migration 0022, tagged with payouts.owner_id. Reads select
 * by owner_id, so the row stays with this owner even if that car later changes owner.
 */
async function ownerPayoutRoutes(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  const one = path.match(/^\/api\/portal\/admin\/owners\/([1-9]\d*)\/payouts\/([1-9]\d*)$/);
  if (one) {
    const ownerId = parsePathId(one[1]);
    const payoutId = parsePathId(one[2]);
    if (ownerId === null || payoutId === null) return notFound();
    if (!(await getOwnerById(db, ownerId))) return notFound();
    if (method !== "DELETE") return methodNotAllowed("DELETE");
    const existing = await getOwnerPayout(db, ownerId, payoutId);
    if (!existing) return notFound();
    await deletePayout(db, Number(existing.car_id), payoutId);
    return json({ ok: true });
  }
  const list = path.match(/^\/api\/portal\/admin\/owners\/([1-9]\d*)\/(payouts|fleet-statement)$/);
  if (!list) return null;
  const ownerId = parsePathId(list[1]);
  if (ownerId === null) return notFound();
  if (!(await getOwnerById(db, ownerId))) return notFound();
  const cars = await listOwnedCars(db, ownerId);
  if (list[2] === "fleet-statement") {
    if (method !== "GET") return methodNotAllowed("GET");
    return fleetResponse(request, db, cars, ownerId);
  }
  if (method !== "POST") return methodNotAllowed("POST");
  if (cars.length === 0) return validationError({ body: "This owner has no cars to record a payout against." });
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parsePayoutCreate(body.value, currentMonthEastern());
  if (!parsed.ok) return validationError(parsed.fields);
  const anchor = payoutAnchorCar(cars);
  // A payout dated before every car's ledger start would never count.
  const ledgerErrors = await payoutLedgerStartErrors(db, cars, parsed.value);
  if (ledgerErrors) return validationError(ledgerErrors);
  let id: number;
  try {
    id = await insertPayout(db, Number(anchor.id), parsed.value, actorId, ownerId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/CHECK constraint failed/i.test(message)) return validationError({ body: "That payout is not valid." });
    if (/FOREIGN KEY constraint failed/i.test(message)) return notFound();
    throw error;
  }
  const row = await getPayout(db, Number(anchor.id), id);
  if (!row) return json({ error: "server_error" }, 500);
  return json({ payout: ownerPayoutJson(row) }, 201);
}

async function expenseListResponse(
  request: Request,
  db: PortalD1,
  carId: number,
  forOwner = false
): Promise<Response> {
  const monthRaw = new URL(request.url).searchParams.get("month");
  const month = parseLedgerMonth(monthRaw);
  if (!month.ok) return validationError(month.fields);
  const rows = await listExpenses(db, carId, month.value ? monthBounds(month.value) : undefined);
  const expenses = rows.map(expenseWithReceiptJson);
  return json({ expenses: forOwner ? expenses.map(ownerExpenseView) : expenses, month: month.value });
}

type ExpenseUpload = { body: unknown; file: ReceiptUpload | null };

/**
 * Admin expense create. JSON works as before. multipart/form-data carries the same JSON in a
 * "data" field plus an optional "file" part (PDF, JPG, PNG or HEIC, up to 10 MB).
 */
async function readExpenseUpload(request: Request): Promise<{ ok: true; value: ExpenseUpload } | { ok: false; response: Response }> {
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

/** Stores the file (R2 first, then its row). A Response means the upload cannot be stored. */
async function storeUpload(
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

async function readExpenseFileOnly(request: Request): Promise<ReceiptUpload | Response> {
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

export async function routeAdminMoney(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number,
  env?: PortalEnv
): Promise<Response | null> {
  if (path === "/api/portal/admin/imports") {
    if (method === "GET") {
      const imports = await listTripImports(db);
      return json({
        imports: imports.map((row) => ({
          id: Number(row.id),
          platform: row.platform,
          filename: row.original_filename,
          rowCount: Number(row.row_count),
          status: row.status,
          createdAt: row.created_at,
          committedAt: row.committed_at,
        })),
      });
    }
    if (method === "POST") {
      const upload = await readImportUpload(request);
      if (!upload.ok) return upload.response;
      const created = await createImportPreview(db, actorId, upload.upload);
      if (!created.ok) {
        if (created.error === "server_error") return json({ error: "server_error" }, created.status);
        return validationError({ file: created.error });
      }
      return json(created.payload, 201);
    }
    return methodNotAllowed("GET, POST");
  }

  // FE-76: Wheelbase trips tied to their deposited payouts (Open / Settled / Flagged). Read-only.
  if (path === "/api/portal/admin/wheelbase-reconciliation") {
    if (method !== "GET") return methodNotAllowed("GET");
    try {
      const result = await wheelbaseReconciliation(db, todayEastern());
      return json({ ...result, flagAfterDays: SHORT_BALANCE_FLAG_DAYS });
    } catch {
      return json({ error: "server_error" }, 500);
    }
  }

  // FE-76: lock a closed month for a manager or car at the amount paid. Dry run unless {"apply": true}.
  if (path === "/api/portal/admin/statement-locks") {
    if (method !== "POST") return methodNotAllowed("POST");
    let parsedBody: unknown = null;
    const raw = (await request.text()).trim();
    if (raw) {
      try {
        parsedBody = JSON.parse(raw);
      } catch {
        return validationError({ body: "Send JSON with kind, subjectId and month." });
      }
    }
    const parsedLock = parseLockRequest(parsedBody, currentMonthEastern());
    if (!parsedLock.ok) return validationError(parsedLock.fields);
    try {
      const outcome = await planOrApplyLock(db, parsedLock.value, actorId, currentMonthEastern());
      return json(outcome.body, outcome.status);
    } catch {
      return json({ error: "server_error" }, 500);
    }
  }

  // Re-apply parked review rows whose type is now mapped. Dry run unless the body is {"apply": true}.
  if (path === "/api/portal/admin/imports/reapply-parked") {
    if (method !== "POST") return methodNotAllowed("POST");
    let apply = false;
    const raw = (await request.text()).trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return validationError({ body: "Send JSON like {\"apply\": true}, or no body for a dry run." });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return validationError({ body: "Send JSON like {\"apply\": true}, or no body for a dry run." });
      }
      apply = (parsed as { apply?: unknown }).apply === true;
    }
    try {
      const result = await reapplyParkedWheelbase(db, { apply });
      return json({ dryRun: !apply, ...result });
    } catch {
      return json({ error: "server_error" }, 500);
    }
  }

  const rowAction = path.match(
    /^\/api\/portal\/admin\/imports\/([1-9]\d*)\/rows\/([1-9]\d*)\/(match|skip|discard)$/
  );
  if (rowAction) {
    const importId = parsePathId(rowAction[1]);
    const rowId = parsePathId(rowAction[2]);
    const action = rowAction[3];
    if (importId === null || rowId === null || !action) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    if (action === "match") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const carId = carIdFromBody(body.value);
      if (carId === null) return validationError({ carId: "Choose a car." });
      const result = await assignImportLine(db, importId, rowId, carId, actorId);
      if (result === "missing") return notFound();
      if (result === "car") return validationError({ carId: "Car not found." });
      if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
      const payload = await importReviewPayload(db, importId);
      return payload ? json(payload) : notFound();
    }
    const result =
      action === "skip"
        ? await skipImportLine(db, importId, rowId)
        : await discardImportLine(db, importId, rowId);
    if (result === "missing") return notFound();
    if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
    if (result === "not_invalid") return json({ error: "conflict", reason: "not_invalid" }, 409);
    const payload = await importReviewPayload(db, importId);
    return payload ? json(payload) : notFound();
  }

  const commitMatch = path.match(/^\/api\/portal\/admin\/imports\/([1-9]\d*)\/commit$/);
  if (commitMatch) {
    if (method !== "POST") return methodNotAllowed("POST");
    const importId = parsePathId(commitMatch[1]);
    if (importId === null) return notFound();
    const result = await commitTripImport(db, importId, actorId);
    if (result === "missing") return notFound();
    if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
    if (result === "unresolved") return json({ error: "conflict", reason: "unresolved_rows" }, 409);
    if (result === "bad_row") return json({ error: "conflict", reason: "bad_row" }, 409);
    const payload = await importReviewPayload(db, importId);
    // Lines left out because their period is closed or the car is retired (car history A2).
    return payload ? json({ ...payload, skippedClosedPeriod: result.skippedClosedPeriod }) : notFound();
  }

  const discardMatch = path.match(/^\/api\/portal\/admin\/imports\/([1-9]\d*)\/discard$/);
  if (discardMatch) {
    if (method !== "POST") return methodNotAllowed("POST");
    const importId = parsePathId(discardMatch[1]);
    if (importId === null) return notFound();
    const result = await discardTripImport(db, importId);
    if (result === "missing") return notFound();
    if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
    const payload = await importReviewPayload(db, importId);
    return payload ? json(payload) : notFound();
  }

  const importMatch = path.match(/^\/api\/portal\/admin\/imports\/([1-9]\d*)$/);
  if (importMatch) {
    if (method !== "GET") return methodNotAllowed("GET");
    const importId = parsePathId(importMatch[1]);
    if (importId === null) return notFound();
    const payload = await importReviewPayload(db, importId);
    return payload ? json(payload) : notFound();
  }

  const expenseFile = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/expenses\/([1-9]\d*)\/file$/);
  if (expenseFile) {
    const carId = parsePathId(expenseFile[1]);
    const expenseId = parsePathId(expenseFile[2]);
    if (carId === null || expenseId === null) return notFound();
    if (method !== "PUT" && method !== "DELETE") return methodNotAllowed("PUT, DELETE");
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    const existing = await getExpense(db, carId, expenseId);
    if (!existing) return notFound();
    if (method === "DELETE") {
      // Unlinks the receipt, then removes the file (row and stored object) unless a request entry
      // still points at it. A detached file has no parent, so nobody could open it anyway.
      let unlinked = false;
      try {
        await setExpenseFile(db, carId, expenseId, null);
        unlinked = true;
      } catch (error) {
        if (!isMissingSchema(error)) throw error;
      }
      if (unlinked) await releaseReceiptForEnv(db, env, existing.file_id, "expense.file.remove");
    } else {
      const upload = await readExpenseFileOnly(request);
      if (upload instanceof Response) return upload;
      const placed = await storeUpload(db, env, upload, actorId);
      if (placed instanceof Response) return placed;
      try {
        await setExpenseFile(db, carId, expenseId, placed.stored.fileId);
      } catch (error) {
        await discardReceipt(db, placed.bucket, placed.stored);
        throw error;
      }
      // The replaced file is now unreferenced: remove it too (unless a request entry still has it).
      if (existing.file_id && existing.file_id !== placed.stored.fileId) {
        await releaseReceiptForEnv(db, env, existing.file_id, "expense.file.replace");
      }
    }
    const row = await getExpense(db, carId, expenseId);
    if (!row) return notFound();
    return json({ expense: expenseWithReceiptJson(row) });
  }

  const expenseOne = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/expenses\/([1-9]\d*)$/);
  if (expenseOne) {
    const carId = parsePathId(expenseOne[1]);
    const expenseId = parsePathId(expenseOne[2]);
    if (carId === null || expenseId === null) return notFound();
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    if (method === "PATCH") {
      const existing = await getExpense(db, carId, expenseId);
      if (!existing) return notFound();
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseExpensePatch(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const next = expenseWriteFromRow(existing, parsed.value);
      const tooEarly = await ledgerStartGuard(db, carId, { entryDate: next.entryDate });
      if (tooEarly) return validationError(tooEarly);
      if (next.amountCents !== Number(existing.amount_cents) && (await expenseLinkedToRequest(db, expenseId))) {
        return json({ error: "conflict", reason: "linked_to_request" }, 409);
      }
      try {
        await updateExpense(db, carId, expenseId, next);
      } catch (error) {
        const denied = await expenseConstraint(error, db, carId);
        if (denied) return denied;
        throw error;
      }
      const row = await getExpense(db, carId, expenseId);
      if (!row) return notFound();
      return json({ expense: expenseWithReceiptJson(row) });
    }
    if (method === "DELETE") {
      const existing = await getExpense(db, carId, expenseId);
      if (!existing) return notFound();
      if (await expenseLinkedToRequest(db, expenseId)) {
        return json({ error: "conflict", reason: "linked_to_request" }, 409);
      }
      await deleteExpense(db, carId, expenseId);
      // Remove the receipt too: its row and the stored object (R2 or Drive). Never fails the delete.
      await releaseReceiptForEnv(db, env, existing.file_id, "expense.delete");
      return json({ ok: true });
    }
    return methodNotAllowed("PATCH, DELETE");
  }

  const expenseList = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/expenses$/);
  if (expenseList) {
    const carId = parsePathId(expenseList[1]);
    if (carId === null) return notFound();
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    if (method === "GET") return expenseListResponse(request, db, carId);
    if (method === "POST") {
      const upload = await readExpenseUpload(request);
      if (!upload.ok) return upload.response;
      const parsed = parseExpenseCreate(upload.value.body);
      if (!parsed.ok) return validationError(parsed.fields);
      const tooEarly = await ledgerStartGuard(db, carId, { entryDate: parsed.value.entryDate });
      if (tooEarly) return validationError(tooEarly);
      let placed: { stored: StoredReceipt; bucket: ReceiptBucket } | null = null;
      if (upload.value.file) {
        const result = await storeUpload(db, env, upload.value.file, actorId);
        if (result instanceof Response) return result;
        placed = result;
      }
      let id: number;
      try {
        id = await insertExpense(db, carId, parsed.value, actorId, placed?.stored.fileId);
      } catch (error) {
        // The expense did not save, so the file must not linger: remove its row and object.
        if (placed) await discardReceipt(db, placed.bucket, placed.stored);
        const denied = await expenseConstraint(error, db, carId);
        if (denied) return denied;
        throw error;
      }
      const row = await getExpense(db, carId, id);
      if (!row) return json({ error: "server_error" }, 500);
      return json({ expense: expenseWithReceiptJson(row) }, 201);
    }
    return methodNotAllowed("GET, POST");
  }

  const ownerPayouts = await ownerPayoutRoutes(request, db, path, method, actorId);
  if (ownerPayouts) return ownerPayouts;

  const statementMatch = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/statement$/);
  if (statementMatch) {
    if (method !== "GET") return methodNotAllowed("GET");
    const carId = parsePathId(statementMatch[1]);
    if (carId === null) return notFound();
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    return statementResponse(request, db, car);
  }

  const reportMatch = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/report$/);
  if (reportMatch) {
    if (method !== "GET") return methodNotAllowed("GET");
    const carId = parsePathId(reportMatch[1]);
    if (carId === null) return notFound();
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    const enabled = Boolean(env && receiptBucket(env)) && (await receiptSchemaReady(db));
    return reportResponse(request, db, carId, enabled);
  }

  return null;
}

export function carIdFromBody(value: unknown): number | null {
  if (!value || typeof value !== "object" || !("carId" in value)) return null;
  const raw = (value as { carId?: unknown }).carId;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim())) {
    const id = Number(raw.trim());
    return Number.isSafeInteger(id) ? id : null;
  }
  return null;
}
