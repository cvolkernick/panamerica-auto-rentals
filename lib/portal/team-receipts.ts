/**
 * Team connector receipts (FE-134): attach a PDF or image receipt to a car expense or a business operating expense,
 * and download it again, over /api/portal/team/* with a team token.
 *
 *   GET    /cars/:id/expenses/:eid/receipt   full, read and expense tokens: the file (same headers as the portal route)
 *   PUT    /cars/:id/expenses/:eid/receipt   full token: attach or replace. Expense token: attach only when the expense
 *                                            has no receipt yet (409 receipt_exists), so it can never destroy a file.
 *   DELETE /cars/:id/expenses/:eid/receipt   full token only: unlink and remove the file. The expense stays.
 *   POST   /business-expenses                full token only: add one business operating expense (JSON, or multipart
 *                                            with "data" = the same JSON and an optional "file").
 *   GET    /business-expenses/:id            full and read tokens: one entry, same shape as create (including receipt).
 *   PATCH  /business-expenses/:id            full token only: any subset of name, category, amountCents, entryDate, note.
 *                                            Updates the row in place. Closed car statement / payout periods do not
 *                                            freeze business expenses (they are not on those books).
 *   GET    /business-expenses/:id/receipt    full and read tokens: the file.
 *   PUT    /business-expenses/:id/receipt    full token only: attach or replace.
 *   DELETE /business-expenses/:id/receipt    full token only.
 *
 * Car expense create with a file is POST /cars/:id/expenses as multipart (team.ts, full token). The payout and ops
 * payout tokens never get here (refused in authorize). The expense token gets 403 on every business-expense route.
 *
 * Same storage, checks and cleanup as the admin forms (receipts.ts): one multipart "file" part, type sniffed from the
 * first bytes (PDF, JPG, PNG or HEIC), at most 10 MB, a random object key, storage first then the expense_files row
 * then the link, and the replaced or removed file deleted for good. Files are never served by a public URL: only these
 * token-gated routes and the signed-in GET /api/portal/files/:id. Car expense receipt changes land in team_write_log as
 * expense.update (before/after = the receipt metadata). Business expense writes have no car, so they are logged as one
 * structured console line ({"teamWrite": ...}) and stamped updated_by like the admin page.
 */
import {
  attachBusinessExpenseFile,
  businessExpenseFileId,
  createBusinessExpense,
  getBusinessExpenseJson,
  isMissingBusinessTable,
  parseBusinessEntryCreate,
  parseBusinessEntryPatch,
  removeBusinessExpenseFile,
  updateBusinessExpense,
} from "./business-financials";
import { guardConflictCode } from "./car-history";
import type { PortalD1 } from "./d1";
import { getCarById } from "./db";
import type { PortalEnv } from "./env";
import { json, readJson, validationError } from "./http";
import { expenseWithReceiptJson, getExpense, type ExpenseRow } from "./money-store";
import { releaseReceiptForEnv } from "./receipt-cleanup";
import {
  discardReceipt,
  getReceiptFile,
  readBodyWithReceipt,
  readReceiptFileOnly,
  receiptJson,
  serveReceiptFile,
  storeReceiptUpload,
} from "./receipts";
import { noteLooksLikePii } from "./team-guard";
import { MAX_ENTRY_CENTS, runLogged, setExpenseFileStatement, teamActorId, writeLogStatement } from "./team-store";

export type TeamReceiptScope = "full" | "read" | "expense";

export const TEAM_BUSINESS_EXPENSES_REST = "/business-expenses";
export const TEAM_EXPENSE_RECEIPT_PATH = /^\/cars\/([1-9]\d*)\/expenses\/([1-9]\d*)\/receipt$/;
const BUSINESS_RECEIPT_PATH = /^\/business-expenses\/([1-9]\d*)\/receipt$/;
const BUSINESS_ENTRY_PATH = /^\/business-expenses\/([1-9]\d*)$/;

export function isTeamBusinessExpensePath(rest: string): boolean {
  return rest === TEAM_BUSINESS_EXPENSES_REST || rest.startsWith(TEAM_BUSINESS_EXPENSES_REST + "/");
}

/** The expense token may PUT a receipt on a car expense (attach only; the route refuses a replace). */
export function expenseTokenMayAttachReceipt(method: string, rest: string): boolean {
  return method.toUpperCase() === "PUT" && TEAM_EXPENSE_RECEIPT_PATH.test(rest);
}

/** Team view of a car expense: the plain fields plus receipt metadata (id, name, type, size) or null. */
export function teamExpenseJson(row: ExpenseRow) {
  return expenseWithReceiptJson(row);
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function fullTokenOnly(): Response {
  return json(
    { error: "forbidden", reason: "receipt_scope", detail: "Replacing or removing a receipt needs the full team token. Nothing was changed." },
    403
  );
}

function receiptMeta(row: ExpenseRow) {
  return receiptJson({
    file_id: row.file_id ?? null,
    file_name: row.file_name ?? null,
    file_type: row.file_type ?? null,
    file_size: row.file_size ?? null,
  });
}

async function serveFileId(env: PortalEnv, db: PortalD1, fileId: number | null | undefined): Promise<Response> {
  if (!fileId) return json({ error: "not_found", reason: "no_receipt" }, 404);
  const row = await getReceiptFile(db, Number(fileId));
  if (!row) return json({ error: "not_found", reason: "no_receipt" }, 404);
  return serveReceiptFile(env, row);
}

/** GET/PUT/DELETE /cars/:id/expenses/:eid/receipt. */
export async function routeTeamExpenseReceipt(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  carId: number,
  expenseId: number,
  method: string,
  scope: TeamReceiptScope,
  agent: string
): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const existing = await getExpense(db, carId, expenseId);
  if (!existing) return notFound();

  if (method === "GET") return serveFileId(env, db, existing.file_id);
  if (method !== "PUT" && method !== "DELETE") return methodNotAllowed("GET, PUT, DELETE");
  if (scope === "read") return json({ error: "read_only_token" }, 403);
  if (existing.category === "commission") {
    return json({ error: "forbidden", reason: "commission_locked", detail: "Commission rows come from the statement. Nothing was changed." }, 403);
  }
  const before = receiptMeta(existing);

  if (method === "DELETE") {
    if (scope !== "full") return fullTokenOnly();
    if (!existing.file_id) return json({ expense: teamExpenseJson(existing), writeLogId: null });
    const [, logId] = await runLogged(
      db,
      setExpenseFileStatement(db, carId, expenseId, null),
      writeLogStatement(db, { agentName: agent, action: "expense.update", carId, entityId: expenseId, before: { receipt: before }, after: { receipt: null } })
    );
    await releaseReceiptForEnv(db, env, Number(existing.file_id), "team.expense.receipt.remove");
    const row = await getExpense(db, carId, expenseId);
    return row ? json({ expense: teamExpenseJson(row), writeLogId: logId }) : notFound();
  }

  // PUT: attach or replace.
  if (scope !== "full" && existing.file_id) {
    return json(
      {
        error: "conflict",
        reason: "receipt_exists",
        detail: "This expense already has a receipt. Only the full team token can replace it. Nothing was changed.",
      },
      409
    );
  }
  const upload = await readReceiptFileOnly(request);
  if (upload instanceof Response) return upload;
  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  const placed = await storeReceiptUpload(db, env, upload, actorId);
  if (placed instanceof Response) return placed;
  let logId: number;
  try {
    [, logId] = await runLogged(
      db,
      setExpenseFileStatement(db, carId, expenseId, placed.stored.fileId),
      writeLogStatement(db, {
        agentName: agent,
        action: "expense.update",
        carId,
        entityId: expenseId,
        before: { receipt: before },
        after: { receipt: { id: placed.stored.fileId, name: upload.name, type: upload.type, sizeBytes: upload.bytes.byteLength } },
      })
    );
  } catch (error) {
    await discardReceipt(db, placed.bucket, placed.stored);
    throw error;
  }
  if (existing.file_id && Number(existing.file_id) !== placed.stored.fileId) {
    await releaseReceiptForEnv(db, env, Number(existing.file_id), "team.expense.receipt.replace");
  }
  const row = await getExpense(db, carId, expenseId);
  return row ? json({ expense: teamExpenseJson(row), writeLogId: logId }) : notFound();
}

function logBusinessWrite(agent: string, action: string, id: number | null, fileId: number | null): void {
  console.log(JSON.stringify({ teamWrite: action, agent, businessExpenseId: id, fileId }));
}

/** POST /business-expenses, GET/PATCH /business-expenses/:id, and GET/PUT/DELETE /business-expenses/:id/receipt. */
export async function routeTeamBusinessExpenses(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  rest: string,
  method: string,
  scope: TeamReceiptScope,
  agent: string
): Promise<Response> {
  // Checked again here (authorize refuses it first) so a future edit cannot widen it.
  if (scope === "expense") {
    return json({ error: "forbidden", reason: "business_financials_scope", detail: "Business expenses need the full team token. Nothing was read or saved." }, 403);
  }
  try {
    return await businessInner(request, env, db, rest, method, scope, agent);
  } catch (error) {
    if (isMissingBusinessTable(error)) return json({ error: "conflict", reason: "migration_pending" }, 409);
    throw error;
  }
}

async function businessInner(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  rest: string,
  method: string,
  scope: TeamReceiptScope,
  agent: string
): Promise<Response> {
  if (rest === TEAM_BUSINESS_EXPENSES_REST) {
    if (method !== "POST") return methodNotAllowed("POST");
    if (scope !== "full") return json({ error: "read_only_token" }, 403);
    const upload = await readBodyWithReceipt(request);
    if (!upload.ok) return upload.response;
    const parsed = parseBusinessEntryCreate(upload.value.body);
    if (!parsed.ok) return validationError(parsed.fields);
    if (parsed.value.amountCents > MAX_ENTRY_CENTS) return validationError({ amountCents: "At most " + MAX_ENTRY_CENTS + " cents per entry." });
    if (noteLooksLikePii(parsed.value.note) || noteLooksLikePii(parsed.value.name)) {
      return validationError({ note: "Leave out emails and phone numbers. Name the vendor and what the expense was." });
    }
    const actorId = await teamActorId(db);
    if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
    const response = await createBusinessExpense(db, env, parsed.value, upload.value.file, actorId);
    if (response.status === 201) {
      const body = (await response.clone().json()) as { entry: { id: number; receipt?: { id: number } | null } };
      logBusinessWrite(agent, "business_expense.create", body.entry.id, body.entry.receipt?.id ?? null);
    }
    return response;
  }
  const entryMatch = BUSINESS_ENTRY_PATH.exec(rest);
  if (entryMatch) {
    const id = Number(entryMatch[1]);
    if (!Number.isSafeInteger(id)) return notFound();
    if (method === "GET") {
      if (scope !== "full" && scope !== "read") {
        return json({ error: "forbidden", reason: "business_financials_scope", detail: "Business expenses need the full or read team token. Nothing was read." }, 403);
      }
      const entry = await getBusinessExpenseJson(db, id);
      return entry ? json({ entry }) : notFound();
    }
    if (method !== "PATCH") return methodNotAllowed("GET, PATCH");
    if (scope !== "full") return json({ error: "read_only_token" }, 403);
    const existing = await getBusinessExpenseJson(db, id);
    if (!existing) return notFound();
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseBusinessEntryPatch(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    if (parsed.value.amountCents !== undefined && parsed.value.amountCents > MAX_ENTRY_CENTS) {
      return validationError({ amountCents: "At most " + MAX_ENTRY_CENTS + " cents per entry." });
    }
    if (noteLooksLikePii(parsed.value.note) || noteLooksLikePii(parsed.value.name)) {
      return validationError({ note: "Leave out emails and phone numbers. Name the vendor and what the expense was." });
    }
    const actorId = await teamActorId(db);
    if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
    try {
      const response = await updateBusinessExpense(db, id, parsed.value, actorId);
      if (response.ok) logBusinessWrite(agent, "business_expense.update", id, existing.receipt?.id ?? null);
      return response;
    } catch (error) {
      if (guardConflictCode(error) === "period_closed") {
        return json(
          {
            error: "conflict",
            reason: "period_closed",
            detail: "This business expense is in a closed statement or payout period and cannot be changed. Nothing was saved.",
          },
          409
        );
      }
      throw error;
    }
  }
  const match = BUSINESS_RECEIPT_PATH.exec(rest);
  if (!match) return notFound();
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id)) return notFound();
  const exists = await db.prepare("SELECT id FROM business_expenses WHERE id = ?").bind(id).first<{ id: number }>();
  if (!exists) return notFound();
  if (method === "GET") return serveFileId(env, db, await businessExpenseFileId(db, id));
  if (method !== "PUT" && method !== "DELETE") return methodNotAllowed("GET, PUT, DELETE");
  if (scope !== "full") return json({ error: "read_only_token" }, 403);
  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  if (method === "DELETE") {
    const previous = await businessExpenseFileId(db, id);
    const response = await removeBusinessExpenseFile(db, env, id, actorId, "team.business_expense.receipt");
    if (response.ok) logBusinessWrite(agent, "business_expense.receipt.remove", id, previous);
    return response;
  }
  const upload = await readReceiptFileOnly(request);
  if (upload instanceof Response) return upload;
  const response = await attachBusinessExpenseFile(db, env, id, upload, actorId, "team.business_expense.receipt");
  if (response.ok) logBusinessWrite(agent, "business_expense.receipt.attach", id, await businessExpenseFileId(db, id));
  return response;
}
