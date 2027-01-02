/**
 * Team connector API: /api/portal/team/*.
 *
 * Team agents (through the car-connector MCP) read and write car records with one
 * scoped service token, PORTAL_TEAM_TOKEN, sent as a Bearer header, plus the calling
 * agent's name in X-Agent-Name. Every write lands in team_write_log with that name.
 *
 * Scope, on purpose:
 * - Cars: list, read, edit details, create (POST /cars, full token, team-create.ts). No delete, no owner reassignment.
 * - Expenses: list, add, edit. Delete only rows the connector itself created.
 * - Income: list all trips; add, edit, and delete only manual (connector) income.
 *   Imported Turo/Wheelbase trips are read-only here; they change by re-import.
 * - Statements: read-only. No payouts, no period close, no owner or guest data.
 * - Renter charges (migration 0031, renter-charges.ts): list, read, create, waive/reopen, log card attempts
 *   (brand + last 4 only). Full token only; renter names are guest data, so no other token reaches them.
 * - Trip imports (team-trip-imports.ts, migration 0032): stage a Wheelbase (2 CSVs) or Turo (1 CSV) preview,
 *   match/skip/discard rows, commit, discard. The same pipeline and guards as the admin Import page. Full token
 *   only: read and expense tokens 403 trip_import_scope, payout tokens 403 payout_token_scope. Guest data is
 *   stripped from every response.
 * - Review items (team-review-items.ts): GET list and GET one, full or read token. POST dismiss, full token
 *   only. Dismiss stamps the same detail.resolved_at / resolved_as the admin re-apply uses, plus a note, and
 *   does not change trips, payments, or payouts. Guest detail is redacted like get_trip_import.
 * - Receipts (team-receipts.ts, FE-134): attach a PDF or image receipt to a car expense (create as multipart, or
 *   PUT /cars/:id/expenses/:eid/receipt) or a business expense (POST /business-expenses, PUT .../receipt), and download
 *   it (GET .../receipt). Full token: everything. Read token: download only. Expense token: download car expense
 *   receipts, and attach one to a car expense that has none (never replace or remove). Payout tokens: nothing.
 *   Expense JSON carries receipt metadata ({ id, name, type, sizeBytes } or null), never a URL.
 *   GET /business-expenses/:id (full or read) returns one business expense and an ETag of updatedAt.
 *   PATCH (full) edits it in place when If-Match or expectedUpdatedAt matches, and logs business_expense.update.
 * - Business financials: GET /business-financials, read-only, full and read tokens only (scope business_financials:read).
 *   Returns the admin page's rollups through the same businessFinancials() code and omits the free-text expenses[] and
 *   revenues[] lists. The expense, payout and ops payout tokens get 403.
 * - Maintenance (maintenance-routes.ts): list, read, create, update, note, link and unlink.
 *   Full token reads and writes. Read token is GET only. Expense, payout and ops payout tokens
 *   get 403 maintenance_token_scope before D1. No reopen, no delete, no reimbursement link.
 *   Writes are maintenance_item_events, not team_write_log, except POST /maintenance/:id/files
 *   which writes one team_write_log row (maintenance.file_upload, migration 0055).
 *   GET /maintenance/:id/files lists linked files; GET /maintenance/:id/files/:fileId streams one
 *   file only when it is linked to that item. POST /maintenance/:id/files (full token) uploads
 *   a quote, invoice, statement, photo or other file with the same storage, kinds, MIME types
 *   and 10 MB cap as the admin UI. GET /maintenance/:id/approval is the current
 *   revision, amount, owner/admin steps and history. No file remove, approve, or decline.
 * - Expense approvals: GET /expense-approvals?status=pending is a read-only queue of pending
 *   manager requests and agent batch lines (item, car, ownerId, amount, stage, submittedAt).
 * - Fleet availability (fleet-availability-sync.ts, migration 0039): POST /fleet-availability/emails ingests Turo and
 *   Wheelbase booking/change/cancellation emails into fleet_availability_bookings (full token only); GET
 *   /fleet-availability/bookings lists stored rows (full or read token). No renter data is stored or returned.
 * - Owner create (team-create.ts): POST /owners { name, email, promoFirstMonth? }. Full token only.
 * - Owner profiles (team-owner-profiles.ts): GET /owners, GET /owners/:id, PATCH /owners/:id { name }. Full token
 *   only; read and expense tokens get 403 owner_profile_scope. Returns id, name, email (read-only), createdAt,
 *   and phone plus SMS consent (read-only). Only name is editable. Payout routes under /owners/:id/ stay payout-token only.
 * - Vehicle connection monitoring (integrations/team.ts): GET /cars/:id/telemetry, full team token only.
 * - Managers: read-only lookup of which manager runs each car today (name, since,
 *   contact_ref "manager:<id>", portal-account flag) and owner_type company/client.
 *   No owner names, no emails, no phone numbers.
 *   GET /managers lists managers and open assignments (no balances, no phone). GET /managers/:id
 *   adds phone and SMS consent from the linked portal account (read-only). GET /managers/:id/ledger
 *   and GET /managers/:id/payout-due are read-only manager money routes for the full and read
 *   tokens only. No bank or account numbers.
 *   GET /managers/:id/splits is the dated share history (full or read token). Expense tokens
 *   403 manager_money_scope. This route does not write.
 * The management fee, carry-forward, and payout-due figures are computed by the
 * statement code from these rows; nothing here sets them.
 *
 * X-Agent-Name is self-asserted by the caller. It is a label for the write log only;
 * nothing is authorized on it. The token is the only credential.
 *
 * Three tokens:
 * - PORTAL_TEAM_TOKEN (full): everything above. Required; unset or short disables the API (404).
 * - PORTAL_TEAM_READ_TOKEN (read, optional): GET routes only. Any other method answers
 *   403 {"error":"read_only_token"} before touching D1 or the write log. Unset, empty or
 *   short never matches, so a blank Bearer can never pass as the read token.
 * - PORTAL_TEAM_PAYOUT_TOKEN (payout, optional, its own secret): GET /whoami, GET /owners/:id/fleet-statement and
 *   POST /owners/:id/payouts for the owner ids in team-payout-scope.ts, and nothing else (team-owner-payouts.ts).
 *   Those two owner routes answer 403 payout_token_only to every other token.
 * - PORTAL_TEAM_OPS_PAYOUT_TOKEN (ops_payout, optional, its own secret, Helm): the same three routes as the payout
 *   token but for any owner that exists in D1 (not only team-payout-scope.ts), and nothing else. Same caps and guards.
 * - PORTAL_TEAM_EXPENSE_TOKEN (expense, optional, its own secret): GET, plus POST to propose an
 *   expense batch and commit an admin-approved one (team-expense-batches.ts). No direct expense
 *   write, no edit, no delete, no income, no car edits: all 403 before D1.
 */
import {
  insuranceColumnsReady,
  setCarInsurance,
  setsInsuranceValue,
  withCarInsurance,
  withOneCarInsurance,
  type InsurancePatch,
} from "./car-insurance";
import { routeTeamCarPhoto, TEAM_CAR_PHOTO_REST, withCarPhoto, withCarPhotos } from "./car-photos";
import { routeTeamCarBlocks, TEAM_CAR_BLOCKS_REST } from "./car-blocks";
import { carJson, getCarById, listAllCars, uniqueField, type CarRow } from "./db";
import type { PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { releaseReceiptForEnv } from "./receipt-cleanup";
import { clientIp } from "./hosts";
import { json, rateLimited, readJson, unauthorized, validationError } from "./http";
import { currentMonthEastern, monthBounds, todayEastern } from "./ledger";
import { ledgerStartGuard } from "./ledger-start";
import { expenseJson, getExpense, listExpenses, type ExpenseRow } from "./money-store";
import { secretsEqual } from "./secrets";
import { handleTeamOwnerRoute, isOwnerPath, payoutTokenAllows } from "./team-owner-payouts";
import { routeTeamManagerAssignments } from "./team-manager-assignments";
import { routeTeamManagerSetup } from "./team-manager-setup";
import { routeTeamManagerLedger } from "./team-manager-ledger";
import { isTeamManagerSplitPath, routeTeamManagerSplits } from "./team-manager-splits";
import { handleTeamOwnerProfiles, isOwnerProfilePath } from "./team-owner-profiles";
import { createTeamCar } from "./team-create";
import { expenseTokenMayPost, handleTeamBatches, isBatchPath } from "./team-expense-batches";
import { expenseGuard, noteLooksLikePii } from "./team-guard";
import { isTeamRenterChargePath, RENTER_CHARGES_TEAM_REST, routeRenterCharges } from "./renter-charges";
import { handleTeamImports, isTeamImportPath } from "./team-trip-imports";
import { handleTeamReviewItems, isTeamReviewItemPath } from "./team-review-items";
import { handleTeamFleetAvailability, isTeamFleetAvailabilityPath } from "./fleet-availability-sync";
import { isTeamMaintenancePath, routeTeamMaintenance } from "./maintenance-routes";
import { listTeamExpenseApprovals, TEAM_EXPENSE_APPROVALS_REST } from "./team-expense-approvals";
import { businessFinancials, isMissingBusinessTable, parseBusinessPeriod } from "./business-financials";
import { routeTeamTelemetry, TEAM_TELEMETRY_REST } from "./integrations/team";
import { readBodyWithReceipt, storeReceiptUpload, discardReceipt } from "./receipts";
import {
  expenseTokenMayAttachReceipt,
  isTeamBusinessExpensePath,
  routeTeamBusinessExpenses,
  routeTeamExpenseReceipt,
  TEAM_EXPENSE_RECEIPT_PATH,
  teamExpenseJson,
} from "./team-receipts";
export { noteLooksLikePii };
import { carStatement } from "./statement-store";
import {
  connectorCreated,
  deleteExpenseStatement,
  getCarManager,
  listCarManagers,
  deleteManualIncomeStatement,
  getIncome,
  incomeJson,
  insertExpenseStatement,
  insertManualIncomeStatement,
  incomeMonthSummary,
  listIncome,
  listWriteLog,
  MANUAL_PLATFORM,
  MAX_ENTRY_CENTS,
  newManualTripId,
  runLogged,
  teamActorId,
  updateCarStatement,
  updateExpenseStatement,
  updateManualIncomeStatement,
  writeLogJson,
  writeLogStatement,
  type IncomeRow,
  type IncomeWrite,
} from "./team-store";
import {
  parseCarPatch,
  parseExpenseCreate,
  parseExpensePatch,
  parseLedgerMonth,
  type ExpenseWrite,
  type FieldErrors,
} from "./validate";

export const TEAM_PREFIX = "/api/portal/team";
export const AGENT_HEADER = "x-agent-name";
export const MIN_TEAM_TOKEN_LENGTH = 32;
export const AGENT_NAME_MAX = 80;
const MAX_INCOME_DAYS = 366;
const MAX_LOG_LIMIT = 200;

export function isTeamPath(path: string): boolean {
  return path === TEAM_PREFIX || path.startsWith(`${TEAM_PREFIX}/`);
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/** Agent label from X-Agent-Name. Percent-encoding is decoded so names can carry emoji. */
export function parseAgentName(raw: string | null): string | null {
  if (raw === null) return null;
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (/[\u0000-\u001F\u007F]/.test(text)) return null;
  text = text.trim().replace(/ +/g, " ");
  if (!text || text.length > AGENT_NAME_MAX) return null;
  return text;
}

/** Car JSON for the connector: no owner name or email (ownerId only). Used for reads and the write log. */
export function teamCarJson(row: CarRow) {
  const car = carJson(row);
  delete car.ownerEmail;
  delete car.ownerName;
  return car;
}

/**
 * Basic per-isolate rate limit for /api/portal/team. Each Worker isolate keeps its own
 * window, so this is a brake on runaway loops, not a global quota.
 */
export const TEAM_RATE_LIMIT = { windowMs: 60_000, maxRequests: 120, maxAuthFailures: 10 } as const;
const rateWindows = new Map<string, { start: number; requests: number; failures: number }>();

function rateWindow(key: string, now: number) {
  let window = rateWindows.get(key);
  if (!window || now - window.start >= TEAM_RATE_LIMIT.windowMs) {
    window = { start: now, requests: 0, failures: 0 };
    rateWindows.set(key, window);
    if (rateWindows.size > 5000) {
      for (const [k, w] of rateWindows) if (now - w.start >= TEAM_RATE_LIMIT.windowMs) rateWindows.delete(k);
    }
  }
  return window;
}

/** Test hook. */
export function resetTeamRateLimit(): void {
  rateWindows.clear();
}

export type TeamScope = "full" | "read" | "expense" | "payout" | "ops_payout";

export const TEAM_SCOPES: Record<TeamScope, string> = {
  full: "cars:read,cars:write,expenses:write,income:write,statements:read,managers:read,managers:write,renter_charges:read,renter_charges:write,trip_imports:read,trip_imports:write,review_items:read,review_items:write,business_financials:read,maintenance:read,maintenance:write,expense_receipts:read,expense_receipts:write,business_expenses:read,business_expenses:write",
  read: "cars:read,expenses:read,income:read,statements:read,managers:read,write_log:read,review_items:read,business_financials:read,maintenance:read,expense_receipts:read,business_expenses:read",
  expense:
    "cars:read,expenses:read,income:read,statements:read,managers:read,write_log:read,expense_batches:propose,expense_batches:commit_approved,renter_charges:read,renter_charges:create,renter_charges:log_attempt,expense_receipts:read,expense_receipts:attach",
  payout: "owner_fleet_statement:read,owner_payouts:create",
  // Same two operations as payout, but for any owner in D1 (not only the allow-listed ids).
  ops_payout: "owner_fleet_statement:read_any_owner,owner_payouts:create_any_owner",
};

/** Read-only token callers may use GET only. */
export function readTokenAllows(method: string): boolean {
  return method.toUpperCase() === "GET";
}

const BUSINESS_FINANCIALS_REST = "/business-financials";

const EXPENSE_STATUS_PATH = /^\/renter-charges\/[1-9]\d*$/;

/**
 * Expense token on renter charges (Grok option 2, 2026-12-09): GET list, GET one charge, GET its attempts,
 * POST a charge, POST an attempt. PATCH (waive/reopen) and anything else is not allowed.
 */
export function expenseTokenRenterChargeAllowed(method: string, rest: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET") return /^\/renter-charges(?:\/[1-9]\d*(?:\/attempts)?)?$/.test(rest);
  if (m === "POST") return /^\/renter-charges(?:\/[1-9]\d*\/attempts)?$/.test(rest);
  return false;
}

/**
 * The create-only expense token may GET anything the read token can, and POST only to propose a
 * batch or commit an approved one. Every other write (PATCH, DELETE, income, car edits) is refused
 * here, before any D1 read. A direct POST /cars/:id/expenses is refused with approval_required.
 */
export function expenseTokenDecision(method: string, rest: string): "allow" | "approval_required" | "scope" {
  if (method.toUpperCase() === "GET") return "allow";
  if (method.toUpperCase() === "POST" && expenseTokenMayPost(rest)) return "allow";
  // Attach a receipt to a car expense that has none (team-receipts.ts refuses a replace with 409 receipt_exists).
  if (expenseTokenMayAttachReceipt(method, rest)) return "allow";
  if (method.toUpperCase() === "POST" && /^\/cars\/[1-9]\d*\/expenses$/.test(rest)) return "approval_required";
  return "scope";
}

async function authorize(
  request: Request,
  env: PortalEnv,
  rest: string
): Promise<{ agent: string; scope: TeamScope } | Response> {
  const expected = env.PORTAL_TEAM_TOKEN?.trim() ?? "";
  if (expected.length < MIN_TEAM_TOKEN_LENGTH) return notFound();
  const readExpected = env.PORTAL_TEAM_READ_TOKEN?.trim() ?? "";
  const readEnabled = readExpected.length >= MIN_TEAM_TOKEN_LENGTH;
  // The expense token must be its own secret: if it equals the full or read token it never matches.
  const expenseExpected = env.PORTAL_TEAM_EXPENSE_TOKEN?.trim() ?? "";
  const expenseEnabled =
    expenseExpected.length >= MIN_TEAM_TOKEN_LENGTH && expenseExpected !== expected && expenseExpected !== readExpected;
  // The payout token must be its own secret too.
  const payoutExpected = env.PORTAL_TEAM_PAYOUT_TOKEN?.trim() ?? "";
  const payoutEnabled =
    payoutExpected.length >= MIN_TEAM_TOKEN_LENGTH &&
    payoutExpected !== expected &&
    payoutExpected !== readExpected &&
    payoutExpected !== expenseExpected;
  // The ops payout token must be its own secret: if it equals ANY other team token it never matches (fail closed).
  // The payout token does not look at it, so a collision can never change what Naka's token does.
  const opsExpected = env.PORTAL_TEAM_OPS_PAYOUT_TOKEN?.trim() ?? "";
  const opsEnabled =
    opsExpected.length >= MIN_TEAM_TOKEN_LENGTH &&
    opsExpected !== expected &&
    opsExpected !== readExpected &&
    opsExpected !== expenseExpected &&
    opsExpected !== payoutExpected;
  const window = rateWindow(clientIp(request), Date.now());
  if (window.failures >= TEAM_RATE_LIMIT.maxAuthFailures) return rateLimited();
  window.requests += 1;
  if (window.requests > TEAM_RATE_LIMIT.maxRequests) return rateLimited();
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9._~+/=-]{1,512})$/.exec(header.trim());
  let scope: TeamScope | null = null;
  if (match) {
    // Always run both compares so timing does not reveal which token (if any) matched.
    const [isFull, isRead, isExpense, isPayout, isOps] = await Promise.all([
      secretsEqual(match[1], expected),
      secretsEqual(match[1], readEnabled ? readExpected : expected),
      secretsEqual(match[1], expenseEnabled ? expenseExpected : expected),
      secretsEqual(match[1], payoutEnabled ? payoutExpected : expected),
      secretsEqual(match[1], opsEnabled ? opsExpected : expected),
    ]);
    if (isFull) scope = "full";
    else if (payoutEnabled && isPayout) scope = "payout";
    else if (opsEnabled && isOps) scope = "ops_payout";
    else if (expenseEnabled && isExpense) scope = "expense";
    else if (readEnabled && isRead) scope = "read";
  }
  if (!scope) {
    window.failures += 1;
    return unauthorized("team_token");
  }
  if (scope === "read" && !readTokenAllows(request.method)) {
    return json({ error: "read_only_token", reason: "This token is read-only. Only GET is allowed." }, 403);
  }
  if (
    (scope === "expense" || scope === "payout" || scope === "ops_payout") &&
    isTeamMaintenancePath(`${TEAM_PREFIX}${rest}`)
  ) {
    return json(
      {
        error: "forbidden",
        reason: "maintenance_token_scope",
        detail: "Maintenance needs the full team token, or the read token for GET. Nothing was read or saved.",
      },
      403
    );
  }
  if (scope === "payout" || scope === "ops_payout") {
    const method = request.method.toUpperCase();
    if (!(method === "GET" && rest === "/whoami") && !payoutTokenAllows(method, rest)) {
      return json(
        {
          error: "forbidden",
          reason: "payout_token_scope",
          detail:
            scope === "ops_payout"
              ? "The ops payout token can read an owner's fleet statement and record that owner's payout. Nothing else."
              : "The payout token can read one owner's fleet statement and record that owner's payout. Nothing else.",
        },
        403
      );
    }
  } else if (isOwnerProfilePath(rest)) {
    // Owner profile routes: full team token only. Payout tokens were already refused above (payout_token_scope).
    if (scope !== "full") {
      return json(
        {
          error: "forbidden",
          reason: "owner_profile_scope",
          detail: "Owner profiles need the full team token. Nothing was read or saved.",
        },
        403
      );
    }
  } else if (isOwnerPath(rest)) {
    return json(
      { error: "forbidden", reason: "payout_token_only", detail: "Owner payout routes need the payout token or the ops payout token." },
      403
    );
  }
  // Trip imports stage and commit platform CSVs: full team token only, for every method (GET included). The
  // payout tokens were already refused above (payout_token_scope); a read-token POST was refused as read_only_token.
  if (scope !== "full" && isTeamImportPath(rest)) {
    return json(
      {
        error: "forbidden",
        reason: "trip_import_scope",
        detail: "Trip imports need the full team token. Nothing was read or saved.",
      },
      403
    );
  }
  // Review items: full or read token. Expense tokens are refused here (their GET allow-list is otherwise wide).
  // A read-token POST was already refused as read_only_token. Payout tokens were refused above.
  if (isTeamReviewItemPath(rest) && scope !== "full" && scope !== "read") {
    return json(
      {
        error: "forbidden",
        reason: "review_items_scope",
        detail: "Review items need the full team token, or the read token for GET. Nothing was read or saved.",
      },
      403
    );
  }
  // Fleet availability email sync (migration 0039): POST needs the full team token; GET the full or read token.
  // Expense tokens never reach it (payout tokens were already refused above).
  if (isTeamFleetAvailabilityPath(rest)) {
    const method = request.method.toUpperCase();
    if (!(scope === "full" || (scope === "read" && method === "GET"))) {
      return json(
        {
          error: "forbidden",
          reason: "fleet_availability_scope",
          detail: "Fleet availability sync needs the full team token (the read token may GET). Nothing was read or saved.",
        },
        403
      );
    }
  }
  // Renter charges carry renter names. The full team token reaches every renter-charge route. The create-only
  // expense token (Helm) reaches only create, log attempt and read (list, get, list attempts); waive/reopen
  // (PATCH) stays full-token or admin only. Read and payout tokens never reach them.
  if (scope !== "full" && isTeamRenterChargePath(rest)) {
    const method = request.method.toUpperCase();
    if (scope === "expense" && expenseTokenRenterChargeAllowed(method, rest)) {
      // allowed: falls through to the agent-name check
    } else if (scope === "expense" && method === "PATCH" && EXPENSE_STATUS_PATH.test(rest)) {
      return json(
        {
          error: "forbidden",
          reason: "renter_charge_status_scope",
          detail:
            "Waiving or reopening a renter charge needs the full team token or an admin. The expense token can create charges, log card attempts and read. Attempts already set open, paid and failed. Nothing was saved.",
        },
        403
      );
    } else {
      return json(
        {
          error: "forbidden",
          reason: "renter_charges_scope",
          detail:
            "Renter charges need the full team token, or the expense token for create, log attempt and read. Nothing was read or saved.",
        },
        403
      );
    }
  }
  // Business financials: full and read tokens only. The expense token may GET everything else, but not this.
  // (The payout and ops payout tokens are already refused above: payout_token_scope.)
  if (scope === "expense" && isTeamManagerSplitPath(rest)) {
    return json(
      {
        error: "forbidden",
        reason: "manager_money_scope",
        detail: "Manager split history needs the full or read team token. Nothing was read or saved.",
      },
      403
    );
  }
  if (scope === "expense" && (rest === BUSINESS_FINANCIALS_REST || isTeamBusinessExpensePath(rest))) {
    return json(
      {
        error: "forbidden",
        reason: "business_financials_scope",
        detail: "Business financials need the full or read team token. Nothing was read.",
      },
      403
    );
  }
  if (scope === "expense" && !(isTeamRenterChargePath(rest) && expenseTokenRenterChargeAllowed(request.method, rest))) {
    const decision = expenseTokenDecision(request.method, rest);
    if (decision === "approval_required") {
      return json(
        {
          error: "forbidden",
          reason: "approval_required",
          detail:
            "The expense token cannot write an expense directly. Propose a batch (POST /expense-batches); an admin approves it in the portal; then commit it.",
        },
        403
      );
    }
    if (decision === "scope") {
      return json(
        {
          error: "forbidden",
          reason: "expense_token_scope",
          detail: "The expense token can read, propose expense batches, and commit approved ones. Nothing else.",
        },
        403
      );
    }
  }
  const agent = parseAgentName(request.headers.get(AGENT_HEADER));
  if (!agent) {
    return json(
      {
        error: "agent_name_required",
        reason: `Send the calling agent's name in X-Agent-Name (1-${AGENT_NAME_MAX} characters, percent-encoded if needed).`,
      },
      400
    );
  }
  return { agent, scope };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalCents(value: unknown, field: string, fields: FieldErrors, allowZero: boolean): number | null | undefined {
  if (value === undefined || value === null) return null;
  const amount = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 || (!allowZero && amount === 0)) {
    fields[field] = "Enter a whole number of cents.";
    return undefined;
  }
  if (amount > MAX_ENTRY_CENTS) {
    fields[field] = `At most ${MAX_ENTRY_CENTS} cents per entry.`;
    return undefined;
  }
  return amount;
}

function requiredCents(value: unknown, field: string, fields: FieldErrors): number | undefined {
  const amount = typeof value === "string" && /^[1-9]\d*$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    fields[field] = "Enter a positive whole number of cents.";
    return undefined;
  }
  if (amount > MAX_ENTRY_CENTS) {
    fields[field] = `At most ${MAX_ENTRY_CENTS} cents per entry.`;
    return undefined;
  }
  return amount;
}

function isoDay(value: unknown, field: string, fields: FieldErrors): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    fields[field] = "Use a real date as YYYY-MM-DD.";
    return undefined;
  }
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1980 || y > 2100 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    fields[field] = "Use a real date as YYYY-MM-DD.";
    return undefined;
  }
  return value;
}

const INCOME_FIELDS = ["startDate", "endDate", "payoutCents", "grossCents", "platformFeesCents", "taxCents"];

/**
 * Manual income is one trip's platform net payout (what the platform actually paid out).
 * The trip length from startDate to endDate picks the fee tier; the statement figures the fee.
 */
export function parseIncome(
  body: unknown,
  base: IncomeWrite | null
): { ok: true; value: IncomeWrite } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) {
    if (!INCOME_FIELDS.includes(key)) fields[key] = "Not a field the connector can set.";
  }
  if (base && !INCOME_FIELDS.some((key) => key in body)) fields.body = "Nothing to update.";
  const pick = <T>(key: string, parse: () => T | undefined, fallback: T | undefined): T | undefined =>
    key in body || !base ? parse() : fallback;
  const startDate = pick("startDate", () => isoDay(body.startDate, "startDate", fields), base?.startDate);
  const endDate = pick("endDate", () => isoDay(body.endDate, "endDate", fields), base?.endDate);
  const payoutCents = pick("payoutCents", () => requiredCents(body.payoutCents, "payoutCents", fields), base?.payoutCents);
  const grossCents = pick("grossCents", () => optionalCents(body.grossCents, "grossCents", fields, false), base?.grossCents ?? null);
  const platformFeesCents = pick(
    "platformFeesCents",
    () => optionalCents(body.platformFeesCents, "platformFeesCents", fields, true),
    base?.platformFeesCents ?? null
  );
  const taxCents = pick("taxCents", () => optionalCents(body.taxCents, "taxCents", fields, true), base?.taxCents ?? null);
  if (startDate && endDate) {
    const days = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000;
    if (days < 0) fields.endDate = "End date must be on or after the start date.";
    else if (days > MAX_INCOME_DAYS) fields.endDate = `A trip can be at most ${MAX_INCOME_DAYS} days.`;
  }
  if (payoutCents !== undefined && taxCents !== undefined && taxCents !== null && taxCents >= payoutCents) {
    fields.taxCents = "Pass-through tax must be less than the payout.";
  }
  if (
    Object.keys(fields).length > 0 ||
    startDate === undefined ||
    endDate === undefined ||
    payoutCents === undefined ||
    grossCents === undefined ||
    platformFeesCents === undefined ||
    taxCents === undefined
  ) {
    return { ok: false, fields };
  }
  return { ok: true, value: { startDate, endDate, payoutCents, grossCents, platformFeesCents, taxCents } };
}

function incomeWriteFromRow(row: IncomeRow): IncomeWrite {
  return {
    startDate: row.start_date,
    endDate: row.end_date ?? row.start_date,
    payoutCents: Number(row.payout_cents),
    grossCents: row.gross_cents === null ? null : Number(row.gross_cents),
    platformFeesCents: row.platform_fees_cents === null ? null : Number(row.platform_fees_cents),
    taxCents: row.tax_cents === null ? null : Number(row.tax_cents),
  };
}

function commissionLocked(): Response {
  return json(
    {
      error: "forbidden",
      reason: "commission_row",
      detail: "Commission rows are admin-only. The connector cannot edit, recategorize, or delete them.",
    },
    403
  );
}

function expenseWriteFromRow(row: ExpenseRow, patch: Partial<ExpenseWrite>): ExpenseWrite {
  return {
    entryDate: patch.entryDate ?? row.entry_date,
    category: patch.category ?? row.category,
    amountCents: patch.amountCents ?? Number(row.amount_cents),
    note: patch.note !== undefined ? patch.note : row.note,
  };
}

function monthParam(request: Request): { ok: true; value: string | null } | { ok: false; response: Response } {
  const parsed = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
  if (!parsed.ok) return { ok: false, response: validationError(parsed.fields) };
  return { ok: true, value: parsed.value };
}

function constraintResponse(error: unknown): Response | null {
  const message = error instanceof Error ? error.message : String(error);
  if (/CHECK constraint failed/i.test(message)) return validationError({ body: "That entry is not valid." });
  if (/FOREIGN KEY constraint failed/i.test(message)) return json({ error: "conflict", reason: "foreign_key" }, 409);
  return null;
}

export async function handleTeam(request: Request, env: PortalEnv, db: PortalD1, path: string): Promise<Response> {
  const rest = path.slice(TEAM_PREFIX.length) || "/";
  const auth = await authorize(request, env, rest);
  if (auth instanceof Response) return auth;
  const agent = auth.agent;
  const method = request.method.toUpperCase();

  const telemetryMatch = TEAM_TELEMETRY_REST.exec(rest);
  if (telemetryMatch) {
    // Connection monitoring is limited to the full team token. Portal admin and owner sessions never authenticate here.
    if (auth.scope !== "full") {
      return json({ error: "forbidden", reason: "telemetry_token_scope" }, 403);
    }
    return routeTeamTelemetry(db, env, telemetryMatch[1], method);
  }

  if (isTeamMaintenancePath(path)) {
    const maintenance = await routeTeamMaintenance(request, db, path, method, agent, env);
    return maintenance ?? notFound();
  }

  if (rest === TEAM_EXPENSE_APPROVALS_REST) {
    if (auth.scope === "payout" || auth.scope === "ops_payout") return notFound();
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    return listTeamExpenseApprovals(request, db);
  }

  if (isOwnerProfilePath(rest)) {
    // Unreachable for any token but full (refused in authorize); checked again so a future edit cannot widen it.
    if (auth.scope !== "full") return notFound();
    return handleTeamOwnerProfiles(request, db, rest, method);
  }
  if (isOwnerPath(rest)) return handleTeamOwnerRoute(request, db, rest, agent, auth.scope === "ops_payout");
  if (isTeamRenterChargePath(rest)) {
    const charges = await routeRenterCharges(request, db, rest.slice(RENTER_CHARGES_TEAM_REST.length), method, agent, {
      includePlate: false,
    });
    return charges ?? notFound();
  }

  if (isTeamImportPath(rest)) {
    // Unreachable for any token but full (refused in authorize); checked again so a future edit cannot widen it.
    if (auth.scope !== "full") return notFound();
    return handleTeamImports(request, db, rest, method, agent);
  }

  if (isTeamReviewItemPath(rest)) {
    if (auth.scope !== "full" && auth.scope !== "read") return notFound();
    return handleTeamReviewItems(request, db, rest, method, agent, auth.scope);
  }

  if (isTeamFleetAvailabilityPath(rest)) {
    // Scope is checked again inside, so a future edit to authorize() cannot widen it.
    const availability = await handleTeamFleetAvailability(request, db, rest, method, agent, auth.scope);
    return availability ?? notFound();
  }

  if (isBatchPath(rest)) {
    // Unreachable for the payout token (refused in authorize); this narrows the type.
    if (auth.scope === "payout" || auth.scope === "ops_payout") return notFound();
    return handleTeamBatches(request, db, rest, auth.scope, agent);
  }

  if (rest === BUSINESS_FINANCIALS_REST) {
    // Narrows the scope again so a future edit to authorize() cannot widen this route.
    if (auth.scope !== "full" && auth.scope !== "read") {
      return json({ error: "forbidden", reason: "business_financials_scope" }, 403);
    }
    if (method !== "GET") return methodNotAllowed("GET");
    const today = todayEastern();
    const parsed = parseBusinessPeriod(new URL(request.url).searchParams, today);
    if (!parsed.ok) return validationError(parsed.fields);
    try {
      const all = await businessFinancials(db, parsed.value, today);
      // Rollups only. expenses[] and revenues[] carry admin free-text names and notes: never exposed here.
      return json({
        period: all.period,
        today: all.today,
        summary: all.summary,
        managementFees: all.managementFees,
        managerPay: all.managerPay,
        retainedExtras: all.retainedExtras,
        renterReimbursements: all.renterReimbursements,
      });
    } catch (error) {
      if (isMissingBusinessTable(error)) return json({ error: "conflict", reason: "migration_pending" }, 409);
      throw error;
    }
  }

  if (rest === "/whoami") {
    if (method !== "GET") return methodNotAllowed("GET");
    return json({ agentName: agent, tokenScope: auth.scope, scope: TEAM_SCOPES[auth.scope] });
  }

  if (rest === "/write-log") {
    if (method !== "GET") return methodNotAllowed("GET");
    const params = new URL(request.url).searchParams;
    const carRaw = params.get("carId");
    const carId = carRaw === null ? undefined : parsePathId(carRaw.trim());
    if (carId === null) return validationError({ carId: "Use a car id." });
    const limitRaw = Number(params.get("limit") ?? "50");
    const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, MAX_LOG_LIMIT) : 50;
    const rows = await listWriteLog(db, { carId, limit });
    return json({ entries: rows.map(writeLogJson) });
  }

  if (rest === "/cars") {
    if (method === "POST") {
      // Unreachable for any token but full (read: read_only_token, expense: expense_token_scope, payout: payout_token_scope).
      if (auth.scope !== "full") return notFound();
      return createTeamCar(request, db, agent);
    }
    if (method !== "GET") return methodNotAllowed("GET, POST");
    const cars = await listAllCars(db);
    return json({ cars: await withCarInsurance(db, await withCarPhotos(db, cars.map(teamCarJson))) });
  }

  // Read-only manager ledger (team-manager-ledger.ts). Must run before assignment routing so
  // GET /managers/:id is not a 404, while /managers/:id/assignments stays on the assignment routes.
  const managerLedger = await routeTeamManagerLedger(request, db, rest, method, auth.scope);
  if (managerLedger) return managerLedger;

  // Dated manager splits. Must run before assignment routing so /managers/:id/splits is not a 404.
  const managerSplits = await routeTeamManagerSplits(request, db, rest, method, auth.scope);
  if (managerSplits) return managerSplits;

  // Manager setup writes (full token): POST /managers, POST /managers/:id/assignments,
  // PATCH /managers/:id/assignments/:assignmentId. GET /managers/:id/assignments stays on the read routes below.
  const managerSetup = await routeTeamManagerSetup(request, db, rest, method, auth.scope, agent);
  if (managerSetup) return managerSetup;

  // Car-manager assignment (FE-189): GET /managers, GET /managers/:id/assignments, GET /cars/:id/managers,
  // POST and DELETE /cars/:id/manager. Writes need the full token (checked inside).
  const managerAssignments = await routeTeamManagerAssignments(request, db, rest, method, auth.scope, agent);
  if (managerAssignments) return managerAssignments;

  if (rest === "/managers/assignments") {
    if (method !== "GET") return methodNotAllowed("GET");
    const today = todayEastern();
    return json({ as_of: today, assignments: await listCarManagers(db, env, today) });
  }

  const managerMatch = /^\/cars\/([1-9]\d*)\/manager$/.exec(rest);
  if (managerMatch) {
    if (method !== "GET") return methodNotAllowed("GET");
    const id = parsePathId(managerMatch[1]);
    if (id === null) return notFound();
    const today = todayEastern();
    const row = await getCarManager(db, env, id, today);
    if (!row) return json({ error: "car_not_found" }, 404);
    return json({ as_of: today, ...row });
  }

  if (isTeamBusinessExpensePath(rest)) {
    // Unreachable for the payout tokens (refused in authorize); this narrows the type.
    if (auth.scope === "payout" || auth.scope === "ops_payout") return notFound();
    return routeTeamBusinessExpenses(request, env, db, rest, method, auth.scope, agent);
  }

  const carBlocksMatch = TEAM_CAR_BLOCKS_REST.exec(rest);
  if (carBlocksMatch) {
    if (auth.scope === "payout" || auth.scope === "ops_payout") return notFound();
    const blockCarId = parsePathId(carBlocksMatch[1]);
    const blockId = carBlocksMatch[2] === undefined ? null : parsePathId(carBlocksMatch[2]);
    if (blockCarId === null || (carBlocksMatch[2] !== undefined && blockId === null)) return notFound();
    return routeTeamCarBlocks(request, db, blockCarId, blockId, method, auth.scope, agent);
  }

  const carPhotoMatch = TEAM_CAR_PHOTO_REST.exec(rest);
  if (carPhotoMatch) {
    if (auth.scope === "payout" || auth.scope === "ops_payout") return notFound();
    const photoCarId = parsePathId(carPhotoMatch[1]);
    if (photoCarId === null) return notFound();
    return routeTeamCarPhoto(request, env, db, photoCarId, method, auth.scope, agent);
  }

  const receiptMatch = TEAM_EXPENSE_RECEIPT_PATH.exec(rest);
  if (receiptMatch) {
    if (auth.scope === "payout" || auth.scope === "ops_payout") return notFound();
    const receiptCarId = parsePathId(receiptMatch[1]);
    const receiptExpenseId = parsePathId(receiptMatch[2]);
    if (receiptCarId === null || receiptExpenseId === null) return notFound();
    return routeTeamExpenseReceipt(request, env, db, receiptCarId, receiptExpenseId, method, auth.scope, agent);
  }

  const match = /^\/cars\/([1-9]\d*)(?:\/(expenses|income|statement)(?:\/([1-9]\d*))?)?$/.exec(rest);
  if (!match) return notFound();
  const carId = parsePathId(match[1]);
  if (carId === null) return notFound();
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const section = match[2];
  const entityId = match[3] ? parsePathId(match[3]) : null;
  if (match[3] && entityId === null) return notFound();

  if (!section) {
    if (method === "GET") return json({ car: await withOneCarInsurance(db, await withCarPhoto(db, teamCarJson(car))) });
    if (method === "PATCH") return patchCar(request, db, car, agent);
    return methodNotAllowed("GET, PATCH");
  }

  if (section === "statement") {
    if (entityId !== null) return notFound();
    if (method !== "GET") return methodNotAllowed("GET");
    const month = monthParam(request);
    if (!month.ok) return month.response;
    const current = currentMonthEastern();
    return json(await carStatement(db, car, month.value ?? current, current));
  }

  const actorId = await teamActorId(db);
  if (actorId === null && method === "POST") return json({ error: "server_error", reason: "no_admin_owner" }, 500);

  if (section === "expenses") {
    if (entityId === null) {
      if (method === "GET") {
        const month = monthParam(request);
        if (!month.ok) return month.response;
        const rows = await listExpenses(db, carId, month.value ? monthBounds(month.value) : undefined);
        return json({ expenses: rows.map(teamExpenseJson), month: month.value });
      }
      if (method === "POST") return createExpense(request, env, db, carId, actorId as number, agent);
      return methodNotAllowed("GET, POST");
    }
    const existing = await getExpense(db, carId, entityId);
    if (!existing) return notFound();
    if (method === "GET") return json({ expense: teamExpenseJson(existing) });
    if ((method === "PATCH" || method === "DELETE") && existing.category === "commission") return commissionLocked();
    if (method === "PATCH") return patchExpense(request, db, carId, existing, agent);
    if (method === "DELETE") {
      if (!(await connectorCreated(db, "expense.create", carId, entityId))) {
        return json(
          { error: "forbidden", reason: "not_connector_entry", detail: "The connector only deletes expenses it created. Ask an admin." },
          403
        );
      }
      const [, logId] = await runLogged(
        db,
        deleteExpenseStatement(db, carId, entityId),
        writeLogStatement(db, {
          agentName: agent,
          action: "expense.delete",
          carId,
          entityId,
          before: expenseJson(existing),
          after: null,
        })
      );
      // An admin may have attached a receipt to this expense: remove it too. Never fails the delete.
      await releaseReceiptForEnv(db, env, existing.file_id, "team.expense.delete");
      return json({ ok: true, writeLogId: logId });
    }
    return methodNotAllowed("GET, PATCH, DELETE");
  }

  // income
  if (entityId === null) {
    if (method === "GET") {
      const month = monthParam(request);
      if (!month.ok) return month.response;
      const bounds = month.value ? monthBounds(month.value) : undefined;
      const rows = await listIncome(db, carId, bounds);
      const summary = bounds ? await incomeMonthSummary(db, carId, bounds) : undefined;
      return json({ income: rows.map(incomeJson), month: month.value, ...(summary ? { summary } : {}) });
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseIncome(body.value, null);
      if (!parsed.ok) return validationError(parsed.fields);
      const externalTripId = newManualTripId();
      let ids: number[];
      try {
        ids = await runLogged(
          db,
          insertManualIncomeStatement(db, carId, externalTripId, parsed.value),
          writeLogStatement(db, {
            agentName: agent,
            action: "income.create",
            carId,
            entityId: "last_insert",
            before: null,
            after: { carId, platform: MANUAL_PLATFORM, externalTripId, ...parsed.value },
          })
        );
      } catch (error) {
        const denied = constraintResponse(error);
        if (denied) return denied;
        throw error;
      }
      const row = await getIncome(db, carId, ids[0]);
      if (!row) return json({ error: "server_error" }, 500);
      return json({ income: incomeJson(row), writeLogId: ids[1] }, 201);
    }
    return methodNotAllowed("GET, POST");
  }
  const existingIncome = await getIncome(db, carId, entityId);
  if (!existingIncome) return notFound();
  if (method === "GET") return json({ income: incomeJson(existingIncome) });
  if (method !== "PATCH" && method !== "DELETE") return methodNotAllowed("GET, PATCH, DELETE");
  if (existingIncome.platform.toLowerCase() !== MANUAL_PLATFORM) {
    return json(
      { error: "forbidden", reason: "imported_trip", detail: "Imported trips are read-only here. Fix them with a corrected re-import." },
      403
    );
  }
  if (method === "DELETE") {
    if (!(await connectorCreated(db, "income.create", carId, entityId))) {
      return json({ error: "forbidden", reason: "not_connector_entry" }, 403);
    }
    const [, logId] = await runLogged(
      db,
      deleteManualIncomeStatement(db, carId, entityId),
      writeLogStatement(db, {
        agentName: agent,
        action: "income.delete",
        carId,
        entityId,
        before: incomeJson(existingIncome),
        after: null,
      })
    );
    return json({ ok: true, writeLogId: logId });
  }
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseIncome(body.value, incomeWriteFromRow(existingIncome));
  if (!parsed.ok) return validationError(parsed.fields);
  const before = incomeJson(existingIncome);
  let ids: number[];
  try {
    ids = await runLogged(
      db,
      updateManualIncomeStatement(db, carId, entityId, parsed.value),
      writeLogStatement(db, {
        agentName: agent,
        action: "income.update",
        carId,
        entityId,
        before,
        after: { ...before, ...parsed.value },
      })
    );
  } catch (error) {
    const denied = constraintResponse(error);
    if (denied) return denied;
    throw error;
  }
  const updated = await getIncome(db, carId, entityId);
  if (!updated) return notFound();
  return json({ income: incomeJson(updated), writeLogId: ids[1] });
}

/** 0047 insurance fields present in a parsed car patch (absent keys are left out). */
function insuranceOf(value: InsurancePatch): InsurancePatch {
  const out: InsurancePatch = {};
  if ("insuranceStatus" in value) out.insuranceStatus = value.insuranceStatus ?? null;
  if ("insuranceType" in value) out.insuranceType = value.insuranceType ?? null;
  return out;
}

async function patchCar(request: Request, db: PortalD1, car: CarRow, agent: string): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (isRecord(body.value) && "ownerId" in body.value) {
    return validationError({ ownerId: "The connector cannot move a car to another owner." });
  }
  const parsed = parseCarPatch(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  // 0047: refuse before changing anything when a non-null insurance value is sent and 0047 is not applied.
  if (setsInsuranceValue(insuranceOf(parsed.value)) && !(await insuranceColumnsReady(db))) {
    return json({ error: "conflict", reason: "migration_pending" }, 409);
  }
  const next = {
    year: parsed.value.year ?? Number(car.year),
    make: parsed.value.make ?? car.make,
    model: parsed.value.model ?? car.model,
    color: parsed.value.color ?? car.color,
    licensePlate: parsed.value.licensePlate ?? car.license_plate,
    vin: parsed.value.vin ?? car.vin,
  };
  const before = await withOneCarInsurance(db, teamCarJson(car));
  let ids: number[];
  try {
    ids = await runLogged(
      db,
      updateCarStatement(db, Number(car.id), next),
      writeLogStatement(db, {
        agentName: agent,
        action: "car.update",
        carId: Number(car.id),
        entityId: Number(car.id),
        before,
        after: { ...before, ...next, ...insuranceOf(parsed.value) },
      })
    );
  } catch (error) {
    if (uniqueField(error) === "vin") {
      return json({ error: "conflict", fields: { vin: "A car with this VIN already exists." } }, 409);
    }
    throw error;
  }
  // 0047 insurance (FE-181): only the keys sent change; logged in the write log before/after above.
  if ((await setCarInsurance(db, Number(car.id), insuranceOf(parsed.value))) === "migration_pending") {
    return json({ error: "conflict", reason: "migration_pending" }, 409);
  }
  const row = await getCarById(db, Number(car.id));
  if (!row) return notFound();
  return json({ car: await withOneCarInsurance(db, teamCarJson(row)), writeLogId: ids[1] });
}

async function createExpense(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  carId: number,
  actorId: number,
  agent: string
): Promise<Response> {
  // JSON as before, or multipart with "data" (the same JSON) and an optional receipt "file" (FE-134).
  const body = await readBodyWithReceipt(request);
  if (!body.ok) return body.response;
  const file = body.value.file;
  const parsed = parseExpenseCreate(body.value.body);
  if (!parsed.ok) return validationError(parsed.fields);
  const guard = expenseGuard(parsed.value);
  if (guard) return validationError(guard);
  const tooEarly = await ledgerStartGuard(db, carId, { entryDate: parsed.value.entryDate });
  if (tooEarly) return validationError(tooEarly);
  // The file is stored first (storage, then its row), so a missing bucket or migration answers 503 before any write.
  const placed = file ? await storeReceiptUpload(db, env, file, actorId) : null;
  if (placed instanceof Response) return placed;
  const receipt = placed && file ? { id: placed.stored.fileId, name: file.name, type: file.type, sizeBytes: file.bytes.byteLength } : null;
  let ids: number[];
  try {
    ids = await runLogged(
      db,
      insertExpenseStatement(db, carId, parsed.value, actorId, placed?.stored.fileId),
      writeLogStatement(db, {
        agentName: agent,
        action: "expense.create",
        carId,
        entityId: "last_insert",
        before: null,
        after: receipt ? { carId, ...parsed.value, receipt } : { carId, ...parsed.value },
      })
    );
  } catch (error) {
    // The expense did not save, so the file must not linger: remove its row and object.
    if (placed) await discardReceipt(db, placed.bucket, placed.stored);
    const denied = constraintResponse(error);
    if (denied) return denied;
    throw error;
  }
  const row = await getExpense(db, carId, ids[0]);
  if (!row) return json({ error: "server_error" }, 500);
  return json({ expense: teamExpenseJson(row), writeLogId: ids[1] }, 201);
}

async function patchExpense(
  request: Request,
  db: PortalD1,
  carId: number,
  existing: ExpenseRow,
  agent: string
): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseExpensePatch(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const guard = expenseGuard(parsed.value);
  if (guard) return validationError(guard);
  const next = expenseWriteFromRow(existing, parsed.value);
  const tooEarly = await ledgerStartGuard(db, carId, { entryDate: next.entryDate });
  if (tooEarly) return validationError(tooEarly);
  const before = expenseJson(existing);
  let ids: number[];
  try {
    ids = await runLogged(
      db,
      updateExpenseStatement(db, carId, Number(existing.id), next),
      writeLogStatement(db, {
        agentName: agent,
        action: "expense.update",
        carId,
        entityId: Number(existing.id),
        before,
        after: { ...before, ...next },
      })
    );
  } catch (error) {
    const denied = constraintResponse(error);
    if (denied) return denied;
    throw error;
  }
  const row = await getExpense(db, carId, Number(existing.id));
  if (!row) return notFound();
  return json({ expense: teamExpenseJson(row), writeLogId: ids[1] });
}
