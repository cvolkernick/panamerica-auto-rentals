/**
 * Approved expense batches (migration 0016 expense_requests, docs/team-connector.md).
 *
 * Stored in expense_requests / expense_request_entries. This module only reads and writes
 * source = 'agent' rows (billing = 'owner'). Manager rows are reserved and never listed or
 * approved here.
 *
 * The create-only expense token (PORTAL_TEAM_EXPENSE_TOKEN) cannot write an expense directly.
 * It can only:
 *   1. POST /expense-batches            propose a batch (stored pending, nothing is written)
 *   2. POST /expense-batches/:id/commit write exactly the stored entries, once, after approval
 * Approval is a portal admin session action (cookie + CSRF), so the token holder cannot mint it:
 *   GET  /api/portal/admin/team-expense-batches[?status=pending|all]  also returns pendingLineCount
 *   GET  /api/portal/admin/team-expense-batches?countOnly=1            { pendingLineCount } only
 *   GET  /api/portal/admin/team-expense-batches/:id
 *   POST /api/portal/admin/team-expense-batches/:id/decisions  { summaryHash, version, decisions: [{ position, decision }] }
 *   POST /api/portal/admin/team-expense-batches/:id/approve    { summaryHash[, version] }  shortcut: approve every pending line
 *   POST /api/portal/admin/team-expense-batches/:id/reject     {[version]}                 shortcut: decline every pending line
 *
 * Each line is decided on its own (migration 0017, expense_request_entries.decision). The batch stays
 * pending until every line is decided, then it is approved (at least one approved line) or rejected
 * (none). The commit writes ONLY the approved lines and is refused while any line is still pending.
 *
 * Decisions and commit both carry the SHA-256 of the canonical entry list, so what an admin
 * approved is what gets written. Decisions also carry the batch version (bumped on every decision),
 * so a page that is out of date gets a 409 instead of overwriting newer data. The commit reads the
 * stored entries, never the request body. No card and no approval means no write.
 */
import { randomToken } from "./codec";
import type { D1Prepared, PortalD1 } from "./d1";
import { getCarById } from "./db";
import { ledgerStartGuard } from "./ledger-start";
import {
  approvalChainSchemaReady,
  evaluateOverrun,
  loadCumulativeMaintenanceCostCents,
  loadLatestRound,
} from "./maintenance-approval-chain";
import { json, readJson, validationError } from "./http";
import { expenseJson, getExpense, type ExpenseRow } from "./money-store";
import { expenseGuard } from "./team-guard";
import { teamActorId } from "./team-store";
import { parseExpenseCreate, type ExpenseWrite, type FieldErrors } from "./validate";

export const EXPENSE_SOURCE = "helm-team-token";
export const MAX_BATCH_ENTRIES = 20;
/** Pending and approved batches stop working this long after they were proposed. */
export const BATCH_TTL_MS = 24 * 60 * 60 * 1000;
export const ADMIN_BATCH_PATH = "/api/portal/admin/team-expense-batches";
export const APPROVAL_PAGE = "/admin/expense-approvals/";

export type BatchStatus = "pending" | "approved" | "rejected" | "committed";
export type EffectiveStatus = BatchStatus | "expired";

export type BatchEntry = ExpenseWrite & { carId: number; maintenanceItemId?: number | null };
export type Decision = "pending" | "approved" | "declined";

type BatchRow = {
  id: number;
  created_at: string;
  updated_at: string;
  version: number;
  source: "agent" | "manager";
  submitted_by_label: string | null;
  agent_name: string | null;
  submitted_by_account_id: number | null;
  status: BatchStatus;
  entry_count: number;
  total_cents: number;
  summary_hash: string;
  expires_at: string | null;
  decided_by: number | null;
  decided_at: string | null;
  decline_reason: string | null;
  resubmit_of: number | null;
  committed_at: string | null;
  commit_nonce: string | null;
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
  file_key: string | null;
  billing: "owner" | "internal";
  expense_id: number | null;
  decision: Decision;
  decided_at: string | null;
  maintenance_item_id?: number | null;
};

const BATCH_COLUMNS = `id, created_at, updated_at, version, source, submitted_by_label, agent_name,
  submitted_by_account_id, status, entry_count, total_cents, summary_hash, expires_at, decided_by,
  decided_at, decline_reason, resubmit_of, committed_at, commit_nonce`;
const ENTRY_COLUMNS_LEGACY = `id, request_id, position, car_id, entry_date, category, amount_cents, note,
  file_key, billing, expense_id, decision, decided_at`;
const ENTRY_COLUMNS = `${ENTRY_COLUMNS_LEGACY}, maintenance_item_id`;

const ENTRY_KEYS = ["carId", "entryDate", "category", "amountCents", "note", "maintenanceItemId"];

function migrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

export function isMissingBatchTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  // A missing column means migration 0017 (per-line decisions) has not been applied yet.
  return /no such table:?\s*(\w+\.)?expense_request|no such column:?\s*(\w+\.)?(decision|decided_at)\b/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveId(raw: string): number | null {
  if (!/^[1-9]\d{0,15}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function dollars(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Canonical form: fixed key order, fixed entry order. The hash covers exactly this. */
export function canonicalEntries(entries: BatchEntry[]): string {
  return JSON.stringify(
    entries.map((entry) => ({
      carId: entry.carId,
      entryDate: entry.entryDate,
      category: entry.category,
      amountCents: entry.amountCents,
      note: entry.note,
    }))
  );
}

export async function summaryHash(entries: BatchEntry[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalEntries(entries)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Strict: unknown keys are refused, and every entry goes through the admin expense validation. */
export function parseProposal(body: unknown): { ok: true; entries: BatchEntry[] } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) if (key !== "entries") fields[key] = "Not a field a proposal can set.";
  const raw = body.entries;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_BATCH_ENTRIES) {
    fields.entries = `Send 1 to ${MAX_BATCH_ENTRIES} entries.`;
    return { ok: false, fields };
  }
  const entries: BatchEntry[] = [];
  raw.forEach((item, index) => {
    const at = `entries[${index}]`;
    if (!isRecord(item)) {
      fields[at] = "Expected an object.";
      return;
    }
    for (const key of Object.keys(item)) {
      if (!ENTRY_KEYS.includes(key)) fields[`${at}.${key}`] = "Not a field an entry can set.";
    }
    const carId = typeof item.carId === "number" && Number.isSafeInteger(item.carId) && item.carId > 0 ? item.carId : null;
    if (carId === null) fields[`${at}.carId`] = "Use a car id.";
    const { carId: _carId, maintenanceItemId: rawMaintId, ...rest } = item;
    void _carId;
    const parsed = parseExpenseCreate(rest);
    if (!parsed.ok) {
      for (const [key, message] of Object.entries(parsed.fields)) fields[`${at}.${key}`] = message;
      return;
    }
    const guard = expenseGuard(parsed.value);
    if (guard) {
      for (const [key, message] of Object.entries(guard)) fields[`${at}.${key}`] = message;
      return;
    }
    let maintenanceItemId: number | null = null;
    if (rawMaintId !== undefined && rawMaintId !== null) {
      if (typeof rawMaintId !== "number" || !Number.isSafeInteger(rawMaintId) || rawMaintId <= 0) {
        fields[`${at}.maintenanceItemId`] = "Use a maintenance item id.";
        return;
      }
      maintenanceItemId = rawMaintId;
    }
    if (parsed.value.category === "maintenance" && maintenanceItemId === null) {
      fields[`${at}.maintenanceItemId`] = "Maintenance expenses must link an approved maintenance item.";
      return;
    }
    if (carId !== null) {
      entries.push({
        carId,
        ...parsed.value,
        ...(parsed.value.category === "maintenance" ? { maintenanceItemId } : {}),
      });
    }
  });
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, entries };
}

/** Car exists and the date is on or after the car's ledger start. Same rules as the direct routes. */
async function validateEntries(db: PortalD1, entries: BatchEntry[], excludeRequestId?: number): Promise<Response | null> {
  const fields: FieldErrors = {};
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const car = await getCarById(db, entry.carId);
    if (!car) {
      fields[`entries[${index}].carId`] = "Car not found.";
      continue;
    }
    const tooEarly = await ledgerStartGuard(db, entry.carId, { entryDate: entry.entryDate });
    if (tooEarly) for (const [key, message] of Object.entries(tooEarly)) fields[`entries[${index}].${key}`] = message;
    if (entry.category === "maintenance") {
      if (!(await approvalChainSchemaReady(db))) {
        fields[`entries[${index}].maintenanceItemId`] = "Approval chain migration 0052 is pending.";
        continue;
      }
      const mItemId = entry.maintenanceItemId ?? null;
      if (mItemId === null) {
        fields[`entries[${index}].maintenanceItemId`] = "Maintenance expenses must link an approved maintenance item.";
        continue;
      }
      const mItem = await db
        .prepare("SELECT id, car_id FROM maintenance_items WHERE id = ?")
        .bind(mItemId)
        .first<{ id: number; car_id: number }>();
      if (!mItem || Number(mItem.car_id) !== entry.carId) {
        fields[`entries[${index}].maintenanceItemId`] = "That maintenance item does not belong to this car.";
        continue;
      }
      const round = await loadLatestRound(db, mItemId);
      if (!round || round.status !== "approved" || Number(round.owner_id) !== Number(car.owner_id)) {
        fields[`entries[${index}].maintenanceItemId`] = "That maintenance item does not have an approved estimate.";
        continue;
      }
      const batchSameItemCents = entries
        .filter((other) => other.category === "maintenance" && other.maintenanceItemId === mItemId)
        .reduce((sum, other) => sum + other.amountCents, 0);
      const existingCost = await loadCumulativeMaintenanceCostCents(db, mItemId, excludeRequestId);
      const overrun = evaluateOverrun(Number(round.estimate_cents), existingCost + batchSameItemCents);
      if (overrun.overrun) {
        fields[`entries[${index}].amountCents`] = overrun.reason ?? "Expense exceeds approved estimate; re-approval is required.";
      }
    }
  }
  return Object.keys(fields).length > 0 ? validationError(fields) : null;
}

function effectiveStatus(row: BatchRow, now: string): EffectiveStatus {
  if ((row.status === "pending" || row.status === "approved") && row.expires_at !== null && row.expires_at <= now) return "expired";
  return row.status;
}

/** Pending lines in non-expired pending agent batches. Used by the admin nav badge and dashboard callout. */
export async function countPendingApprovalLines(db: PortalD1, now = new Date()): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM expense_request_entries e
       INNER JOIN expense_requests r ON r.id = e.request_id
       WHERE r.source = 'agent'
         AND r.status = 'pending'
         AND (r.expires_at IS NULL OR r.expires_at > ?)
         AND e.decision = 'pending'`
    )
    .bind(nowIso(now))
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function loadBatch(db: PortalD1, id: number): Promise<{ row: BatchRow; entries: EntryRow[] } | null> {
  const row = await db
    .prepare(`SELECT ${BATCH_COLUMNS} FROM expense_requests WHERE id = ? AND source = 'agent'`)
    .bind(id)
    .first<BatchRow>();
  if (!row) return null;
  let result: { results: EntryRow[] };
  try {
    result = await db
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM expense_request_entries WHERE request_id = ? ORDER BY position`)
      .bind(id)
      .all<EntryRow>();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/no such column/i.test(msg)) throw error;
    result = await db
      .prepare(`SELECT ${ENTRY_COLUMNS_LEGACY} FROM expense_request_entries WHERE request_id = ? ORDER BY position`)
      .bind(id)
      .all<EntryRow>();
  }
  return { row, entries: result.results };
}

function rowEntry(row: EntryRow): BatchEntry {
  return {
    carId: Number(row.car_id),
    entryDate: row.entry_date,
    category: row.category as BatchEntry["category"],
    amountCents: Number(row.amount_cents),
    note: row.note,
    ...(row.maintenance_item_id !== undefined && row.maintenance_item_id !== null
      ? { maintenanceItemId: Number(row.maintenance_item_id) }
      : {}),
  };
}

async function carLabel(db: PortalD1, carId: number): Promise<string> {
  const car = await getCarById(db, carId);
  return car ? `${car.year} ${car.make} ${car.model} ${car.license_plate}` : `car ${carId}`;
}

async function existingMatch(db: PortalD1, entry: BatchEntry): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT id FROM expenses
       WHERE car_id = ? AND entry_date = ? AND category = ? AND amount_cents = ? AND note IS ?
       ORDER BY id LIMIT 1`
    )
    .bind(entry.carId, entry.entryDate, entry.category, entry.amountCents, entry.note)
    .first<{ id: number }>();
  return row ? Number(row.id) : null;
}

/** The exact lines an approval card or page shows: car, date, category, amount, note. */
export function summaryLine(index: number, label: string, entry: BatchEntry): string {
  return `${index}. ${label} | ${entry.entryDate} | ${entry.category} | ${dollars(entry.amountCents)} | ${entry.note ?? "(no note)"}`;
}

async function batchJson(db: PortalD1, loaded: { row: BatchRow; entries: EntryRow[] }, now: string) {
  const { row, entries } = loaded;
  const items = await Promise.all(
    entries.map(async (entry, index) => {
      const value = rowEntry(entry);
      const label = await carLabel(db, value.carId);
      return {
        position: Number(entry.position),
        ...value,
        car: label,
        amount: dollars(value.amountCents),
        decision: entry.decision,
        decidedAt: entry.decided_at,
        expenseId: entry.expense_id === null ? null : Number(entry.expense_id),
        // An identical expense already exists (checked at read time). Shown so a retry is not booked twice by mistake.
        existingExpenseId: row.status === "committed" ? null : await existingMatch(db, value),
        line: summaryLine(index + 1, label, value),
      };
    })
  );
  const approvedCents = items.filter((item) => item.decision === "approved").reduce((sum, item) => sum + item.amountCents, 0);
  return {
    id: Number(row.id),
    version: Number(row.version),
    status: effectiveStatus(row, now),
    source: row.submitted_by_label ?? EXPENSE_SOURCE,
    agentName: row.agent_name ?? "",
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    committedAt: row.committed_at,
    entryCount: Number(row.entry_count),
    totalCents: Number(row.total_cents),
    total: dollars(Number(row.total_cents)),
    summaryHash: row.summary_hash,
    pendingLines: items.filter((item) => item.decision === "pending").length,
    approvedLines: items.filter((item) => item.decision === "approved").length,
    declinedLines: items.filter((item) => item.decision === "declined").length,
    approvedTotalCents: approvedCents,
    approvedTotal: dollars(approvedCents),
    entries: items,
    summary: items.map((item) => item.line),
    approvalPage: APPROVAL_PAGE,
  };
}

function nowIso(now: Date): string {
  return now.toISOString();
}

// ---- team API (expense token) ----------------------------------------------------------------

export const BATCH_PREFIX = "/expense-batches";

/** Paths under the team API that belong to this module. */
export function isBatchPath(rest: string): boolean {
  return rest === BATCH_PREFIX || rest.startsWith(`${BATCH_PREFIX}/`);
}

/** The only writes the create-only token may make. */
export function expenseTokenMayPost(rest: string): boolean {
  return rest === BATCH_PREFIX || /^\/expense-batches\/[1-9]\d{0,15}\/commit$/.test(rest);
}

export async function handleTeamBatches(
  request: Request,
  db: PortalD1,
  rest: string,
  scope: "full" | "read" | "expense",
  agent: string,
  now = new Date()
): Promise<Response> {
  const method = request.method.toUpperCase();
  try {
    if (rest === BATCH_PREFIX) {
      if (method === "GET") return await listForTeam(request, db, now);
      if (method === "POST") {
        if (scope !== "expense") return expenseTokenOnly();
        return await propose(request, db, agent, now);
      }
      return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    }
    const match = /^\/expense-batches\/([1-9]\d{0,15})(\/commit)?$/.exec(rest);
    const id = match ? parsePositiveId(match[1]) : null;
    if (!match || id === null) return json({ error: "not_found" }, 404);
    if (!match[2]) {
      if (method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      const loaded = await loadBatch(db, id);
      if (!loaded) return json({ error: "batch_not_found" }, 404);
      return json({ batch: await batchJson(db, loaded, nowIso(now)) });
    }
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (scope !== "expense") return expenseTokenOnly();
    return await commit(request, db, id, agent, now);
  } catch (error) {
    if (isMissingBatchTable(error)) return migrationPending();
    throw error;
  }
}

function expenseTokenOnly(): Response {
  return json(
    {
      error: "forbidden",
      reason: "expense_token_only",
      detail: "Only the create-only expense token proposes and commits batches. The full token writes directly.",
    },
    403
  );
}

async function listForTeam(request: Request, db: PortalD1, now: Date): Promise<Response> {
  const status = new URL(request.url).searchParams.get("status");
  const filtered = status && ["pending", "approved", "rejected", "committed"].includes(status);
  const statement = filtered
    ? db.prepare(`SELECT ${BATCH_COLUMNS} FROM expense_requests WHERE source = 'agent' AND status = ? ORDER BY id DESC LIMIT 50`)
    : db.prepare(`SELECT ${BATCH_COLUMNS} FROM expense_requests WHERE source = 'agent' ORDER BY id DESC LIMIT 50`);
  const rows = await (filtered ? statement.bind(status) : statement.bind()).all<BatchRow>();
  const iso = nowIso(now);
  return json({
    batches: rows.results.map((row) => ({
      id: Number(row.id),
      version: Number(row.version),
      status: effectiveStatus(row, iso),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      entryCount: Number(row.entry_count),
      totalCents: Number(row.total_cents),
      summaryHash: row.summary_hash,
    })),
  });
}

async function propose(request: Request, db: PortalD1, agent: string, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseProposal(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const invalid = await validateEntries(db, parsed.entries);
  if (invalid) return invalid;
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");
  const hash = await summaryHash(parsed.entries);
  const total = parsed.entries.reduce((sum, entry) => sum + entry.amountCents, 0);
  const expiresAt = new Date(now.getTime() + BATCH_TTL_MS).toISOString();
  const statements: D1Prepared[] = [
    db
      .prepare(
        `INSERT INTO expense_requests (source, submitted_by_label, agent_name, status, entry_count, total_cents, summary_hash, expires_at)
         VALUES ('agent', ?, ?, 'pending', ?, ?, ?, ?)`
      )
      .bind(EXPENSE_SOURCE, agent, parsed.entries.length, total, hash, expiresAt),
    ...parsed.entries.map((entry, index) =>
      db
        .prepare(
          `INSERT INTO expense_request_entries (request_id, position, car_id, entry_date, category, amount_cents, note, billing, maintenance_item_id)
           VALUES ((SELECT MAX(id) FROM expense_requests), ?, ?, ?, ?, ?, ?, 'owner', ?)`
        )
        .bind(index + 1, entry.carId, entry.entryDate, entry.category, entry.amountCents, entry.note, entry.maintenanceItemId ?? null)
    ),
  ];
  const results = (await db.batch(statements)) as { meta?: { last_row_id?: number } }[];
  const id = Number(results[0]?.meta?.last_row_id ?? 0);
  const loaded = await loadBatch(db, id);
  if (!loaded) return json({ error: "server_error" }, 500);
  return json({ batch: await batchJson(db, loaded, nowIso(now)) }, 201);
}

async function commit(request: Request, db: PortalD1, id: number, agent: string, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const sent = isRecord(body.value) ? body.value.summaryHash : undefined;
  if (typeof sent !== "string" || !/^[0-9a-f]{64}$/.test(sent)) {
    return validationError({ summaryHash: "Send the summaryHash the proposal returned." });
  }
  const loaded = await loadBatch(db, id);
  if (!loaded) return json({ error: "batch_not_found" }, 404);
  const { row } = loaded;
  if (row.status === "committed") return json({ error: "conflict", reason: "already_committed" }, 409);
  if (row.status === "rejected") return json({ error: "conflict", reason: "batch_rejected" }, 409);
  const iso = nowIso(now);
  if (row.expires_at !== null && row.expires_at <= iso) return json({ error: "gone", reason: "batch_expired" }, 410);
  if (row.status !== "approved") {
    // Still pending: nothing is committable until every line has a decision.
    const pendingLines = loaded.entries.filter((entry) => entry.decision === "pending").length;
    return json(
      {
        error: "forbidden",
        reason: "approval_required",
        detail:
          pendingLines > 0 && pendingLines < loaded.entries.length
            ? `${pendingLines} of ${loaded.entries.length} lines still need a decision. Nothing was written.`
            : "An admin has not approved this batch. Nothing was written.",
        pendingLines,
        approvalPage: APPROVAL_PAGE,
      },
      403
    );
  }
  if (sent !== row.summary_hash) return json({ error: "conflict", reason: "hash_mismatch" }, 409);
  // The stored entries must still hash to what was approved (a row edited in D1 would not).
  if ((await summaryHash(loaded.entries.map(rowEntry))) !== row.summary_hash) {
    return json({ error: "conflict", reason: "hash_mismatch" }, 409);
  }
  // A batch is only 'approved' once every line is decided. A pending line here means the batch was approved
  // by the pre-0017 code after the migration; refuse and write nothing (re-run the 0017 backfill).
  if (loaded.entries.some((entry) => entry.decision === "pending")) {
    return json({ error: "conflict", reason: "lines_undecided" }, 409);
  }
  // Only the approved lines are written. Declined lines never are.
  const approvedRows = loaded.entries.filter((entry) => entry.decision === "approved");
  if (approvedRows.length === 0) return json({ error: "conflict", reason: "nothing_approved" }, 409);
  const invalid = await validateEntries(db, approvedRows.map(rowEntry), id);
  if (invalid) return invalid;
  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");

  // Re-check maintenance approval and cumulative overrun on commit for maintenance-category lines only.
  const maintTotalsInBatch = new Map<number, number>();
  for (const approvedRow of approvedRows) {
    if (approvedRow.category !== "maintenance") continue;
    const mItemId =
      approvedRow.maintenance_item_id === null || approvedRow.maintenance_item_id === undefined
        ? null
        : Number(approvedRow.maintenance_item_id);
    if (mItemId === null) {
      return json(
        { error: "conflict", reason: "maintenance_item_required", detail: "Maintenance batch lines require a linked approved maintenance item." },
        409
      );
    }
    const car = await getCarById(db, Number(approvedRow.car_id));
    if (!car) return json({ error: "conflict", reason: "car_missing" }, 409);
    const round = await loadLatestRound(db, mItemId);
    if (!round || round.status !== "approved" || Number(round.owner_id) !== Number(car.owner_id)) {
      return json(
        { error: "conflict", reason: "maintenance_not_approved", detail: "Linked maintenance item no longer has an approved estimate." },
        409
      );
    }
    maintTotalsInBatch.set(mItemId, (maintTotalsInBatch.get(mItemId) ?? 0) + Number(approvedRow.amount_cents));
  }
  for (const [mItemId, batchCents] of maintTotalsInBatch) {
    const round = await loadLatestRound(db, mItemId);
    if (!round) continue;
    const otherCost = await loadCumulativeMaintenanceCostCents(db, mItemId, id);
    const overrun = evaluateOverrun(Number(round.estimate_cents), otherCost + batchCents);
    if (overrun.overrun) {
      return json(
        { error: "conflict", reason: "overrun_requires_reapproval", detail: overrun.reason ?? "Expense exceeds approved estimate; re-approval is required." },
        409
      );
    }
  }

  const nonce = randomToken(16);
  const statements: D1Prepared[] = [
    // The one commit that flips approved -> committed owns the nonce; every statement below is guarded by it,
    // so a replay or a parallel commit inserts nothing.
    db
      .prepare(
        `UPDATE expense_requests
         SET status = 'committed', committed_at = ?, commit_nonce = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND source = 'agent' AND status = 'approved' AND expires_at > ?
           AND NOT EXISTS (SELECT 1 FROM expense_request_entries WHERE request_id = ? AND decision = 'pending')`
      )
      .bind(iso, nonce, iso, id, iso, id),
  ];
  approvedRows.forEach((row) => {
    const position = Number(row.position);
    const entry = rowEntry(row);
    statements.push(
      db
        .prepare(
          `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by)
           SELECT car_id, entry_date, category, amount_cents, note, ?
           FROM expense_request_entries
           WHERE request_id = ? AND position = ? AND decision = 'approved'
             AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND source = 'agent' AND commit_nonce = ?)`
        )
        .bind(actorId, id, position, id, nonce),
      // Same nonce guard as the insert above, so when this runs the previous statement was this commit's
      // insert and last_insert_rowid() is that expense. For a losing commit the guard is false and nothing runs.
      db
        .prepare(
          `UPDATE expense_request_entries SET expense_id = last_insert_rowid()
           WHERE request_id = ? AND position = ? AND decision = 'approved'
             AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND source = 'agent' AND commit_nonce = ?)`
        )
        .bind(id, position, id, nonce),
      db
        .prepare(
          `INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json)
           SELECT ?, 'expense.create', car_id, expense_id, NULL, ?
           FROM expense_request_entries
           WHERE request_id = ? AND position = ? AND decision = 'approved' AND expense_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND source = 'agent' AND commit_nonce = ?)`
        )
        .bind(
          agent,
          JSON.stringify({ ...entry, source: EXPENSE_SOURCE, batchId: id, batchPosition: position }),
          id,
          position,
          id,
          nonce
        )
    );
    if (row.category === "maintenance" && row.maintenance_item_id !== null && row.maintenance_item_id !== undefined) {
      statements.push(
        db
          .prepare(
            `INSERT INTO maintenance_links
               (item_id, car_id, link_type, target_id, document_kind, snapshot_cents, snapshot_date, created_by)
             SELECT maintenance_item_id, car_id, 'expense', expense_id, 'receipt', amount_cents, entry_date, ?
               FROM expense_request_entries
              WHERE request_id = ? AND position = ? AND decision = 'approved'
                AND expense_id IS NOT NULL AND maintenance_item_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM expense_requests WHERE id = ? AND source = 'agent' AND commit_nonce = ?)`
          )
          .bind(actorId, id, position, id, nonce)
      );
    }
  });
  let results: { meta?: { changes?: number } }[];
  try {
    results = (await db.batch(statements)) as { meta?: { changes?: number } }[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/CHECK constraint failed/i.test(message)) return validationError({ body: "That entry is not valid." });
    if (/FOREIGN KEY constraint failed/i.test(message)) return json({ error: "conflict", reason: "foreign_key" }, 409);
    throw error;
  }
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    return json({ error: "conflict", reason: "already_committed" }, 409);
  }
  const done = await loadBatch(db, id);
  if (!done) return json({ error: "server_error" }, 500);
  const expenses: ReturnType<typeof expenseJson>[] = [];
  for (const entry of done.entries) {
    if (entry.decision !== "approved") continue;
    const expense: ExpenseRow | null =
      entry.expense_id === null ? null : await getExpense(db, Number(entry.car_id), Number(entry.expense_id));
    if (expense) expenses.push(expenseJson(expense));
  }
  return json({ batch: await batchJson(db, done, iso), expenses }, 201);
}

// ---- admin API (portal session; the handler already ran the admin check and CSRF) -----------------

export async function routeAdminBatches(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number,
  now = new Date()
): Promise<Response | null> {
  if (path !== ADMIN_BATCH_PATH && !path.startsWith(`${ADMIN_BATCH_PATH}/`)) return null;
  try {
    if (path === ADMIN_BATCH_PATH) {
      if (method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      const url = new URL(request.url);
      const pendingLineCount = await countPendingApprovalLines(db, now);
      // Light path for the nav badge and dashboard callout: no batch payloads.
      if (url.searchParams.get("countOnly") === "1") return json({ pendingLineCount });
      const status = url.searchParams.get("status") ?? "pending";
      const statement =
        status === "all"
          ? db.prepare(`SELECT ${BATCH_COLUMNS} FROM expense_requests WHERE source = 'agent' ORDER BY id DESC LIMIT 50`)
          : db.prepare(`SELECT ${BATCH_COLUMNS} FROM expense_requests WHERE source = 'agent' AND status = ? ORDER BY id DESC LIMIT 50`);
      const rows = await (status === "all" ? statement.bind() : statement.bind(status)).all<BatchRow>();
      const iso = nowIso(now);
      const batches = [];
      for (const row of rows.results) {
        const loaded = await loadBatch(db, Number(row.id));
        if (loaded) batches.push(await batchJson(db, loaded, iso));
      }
      // A pending batch past its expiry is shown as expired, not as something to approve.
      return json({
        batches: status === "pending" ? batches.filter((batch) => batch.status === "pending") : batches,
        pendingLineCount,
      });
    }
    const match = /^\/api\/portal\/admin\/team-expense-batches\/([1-9]\d{0,15})(?:\/(approve|reject|decisions))?$/.exec(path);
    const id = match ? parsePositiveId(match[1]) : null;
    if (!match || id === null) return json({ error: "not_found" }, 404);
    const loaded = await loadBatch(db, id);
    if (!loaded) return json({ error: "batch_not_found" }, 404);
    const action = match[2];
    if (!action) {
      if (method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      return json({ batch: await batchJson(db, loaded, nowIso(now)) });
    }
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    return await decide(request, db, loaded, action as "approve" | "reject" | "decisions", actorId, now);
  } catch (error) {
    if (isMissingBatchTable(error)) return migrationPending();
    throw error;
  }
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Strict: unknown keys are refused, one decision per position, only approved or declined. */
export function parseDecisions(
  body: Record<string, unknown>,
  entryCount: number
): { ok: true; decisions: Map<number, "approved" | "declined"> } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) {
    if (!["summaryHash", "version", "decisions"].includes(key)) fields[key] = "Not a field a decision can set.";
  }
  const raw = body.decisions;
  const decisions = new Map<number, "approved" | "declined">();
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_BATCH_ENTRIES) {
    fields.decisions = `Send 1 to ${MAX_BATCH_ENTRIES} decisions.`;
    return { ok: false, fields };
  }
  raw.forEach((item, index) => {
    const at = `decisions[${index}]`;
    if (!isRecord(item)) {
      fields[at] = "Expected an object.";
      return;
    }
    for (const key of Object.keys(item)) if (key !== "position" && key !== "decision") fields[`${at}.${key}`] = "Not a field a decision can set.";
    const position = item.position;
    if (typeof position !== "number" || !Number.isSafeInteger(position) || position < 1 || position > entryCount) {
      fields[`${at}.position`] = "Use a line number from this batch.";
    } else if (decisions.has(position)) {
      fields[`${at}.position`] = "Each line can be decided once per request.";
    }
    if (item.decision !== "approved" && item.decision !== "declined") {
      fields[`${at}.decision`] = "Use approved or declined.";
    }
    if (Object.keys(fields).every((key) => !key.startsWith(at))) {
      decisions.set(position as number, item.decision as "approved" | "declined");
    }
  });
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, decisions };
}

async function decide(
  request: Request,
  db: PortalD1,
  loaded: { row: BatchRow; entries: EntryRow[] },
  action: "approve" | "reject" | "decisions",
  actorId: number,
  now: Date
): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const input = isRecord(body.value) ? body.value : {};
  const { row } = loaded;
  const iso = nowIso(now);

  // What was decided, per line position. approve / reject are shortcuts over every still-pending line.
  let decisions: Map<number, "approved" | "declined">;
  if (action === "decisions") {
    if (!isRecord(body.value)) return validationError({ body: "Expected an object." });
    const fields: FieldErrors = {};
    if (typeof input.summaryHash !== "string" || !HASH_PATTERN.test(input.summaryHash)) {
      fields.summaryHash = "Send the summaryHash shown for this batch.";
    }
    if (typeof input.version !== "number" || !Number.isSafeInteger(input.version) || input.version < 1) {
      fields.version = "Send the version shown for this batch.";
    }
    const parsed = parseDecisions(input, loaded.entries.length);
    if (!parsed.ok) Object.assign(fields, parsed.fields);
    if (Object.keys(fields).length > 0 || !parsed.ok) return validationError(fields);
    decisions = parsed.decisions;
  } else {
    const fields: FieldErrors = {};
    for (const key of Object.keys(input)) {
      if (key !== "summaryHash" && key !== "version") fields[key] = "Not a field a decision can set.";
    }
    // Approving needs the hash of what the admin was looking at. Declining does not.
    if (action === "approve" && (typeof input.summaryHash !== "string" || !HASH_PATTERN.test(input.summaryHash))) {
      fields.summaryHash = "Send the summaryHash shown for this batch.";
    }
    if (input.version !== undefined && (typeof input.version !== "number" || !Number.isSafeInteger(input.version) || input.version < 1)) {
      fields.version = "Send the version shown for this batch.";
    }
    if (Object.keys(fields).length > 0) return validationError(fields);
    decisions = new Map();
    for (const entry of loaded.entries) {
      if (entry.decision === "pending") decisions.set(Number(entry.position), action === "approve" ? "approved" : "declined");
    }
  }

  // Terminal or expired batches answer the same way they always did.
  const before = effectiveStatus(row, iso);
  if (before === "expired") return json({ error: "gone", reason: "batch_expired" }, 410);
  if (before !== "pending") return json({ error: "conflict", reason: `batch_${before}` }, 409);

  const sentHash = input.summaryHash;
  const needsHash = action !== "reject";
  if (needsHash && sentHash !== row.summary_hash) return json({ error: "conflict", reason: "hash_mismatch" }, 409);
  // The stored entries must still hash to what the admin was shown (a row edited in D1 would not).
  if (needsHash && (await summaryHash(loaded.entries.map(rowEntry))) !== row.summary_hash) {
    return json({ error: "conflict", reason: "hash_mismatch" }, 409);
  }
  const sentVersion = typeof input.version === "number" ? input.version : null;
  if (sentVersion !== null && sentVersion !== Number(row.version)) {
    return json({ error: "conflict", reason: "stale_version", version: Number(row.version) }, 409);
  }
  const byPosition = new Map(loaded.entries.map((entry) => [Number(entry.position), entry]));
  for (const position of decisions.keys()) {
    if (byPosition.get(position)?.decision !== "pending") {
      return json({ error: "conflict", reason: "line_already_decided", position }, 409);
    }
  }
  if (decisions.size === 0) return json({ error: "conflict", reason: "nothing_to_decide" }, 409);
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");

  const version = Number(row.version);
  const id = Number(row.id);
  // Every statement below is guarded by the batch still being pending at the version the admin saw. D1 runs a
  // batch as one transaction, one at a time: a second request with the same version finds the version bumped
  // and changes nothing.
  const statements: D1Prepared[] = [...decisions].map(([position, decision]) =>
    db
      .prepare(
        `UPDATE expense_request_entries SET decision = ?, decided_at = ?
         WHERE request_id = ? AND position = ? AND decision = 'pending'
           AND EXISTS (SELECT 1 FROM expense_requests
                       WHERE id = ? AND source = 'agent' AND status = 'pending' AND version = ? AND expires_at > ?)`
      )
      .bind(decision, iso, id, position, id, version, iso)
  );
  // Once no line is pending the batch is decided: approved if any line was approved, otherwise rejected.
  statements.push(
    db
      .prepare(
        `UPDATE expense_requests
         SET status = CASE
               WHEN EXISTS (SELECT 1 FROM expense_request_entries WHERE request_id = ?1 AND decision = 'pending') THEN 'pending'
               WHEN EXISTS (SELECT 1 FROM expense_request_entries WHERE request_id = ?1 AND decision = 'approved') THEN 'approved'
               ELSE 'rejected' END,
             decided_by = ?2,
             decided_at = CASE
               WHEN EXISTS (SELECT 1 FROM expense_request_entries WHERE request_id = ?1 AND decision = 'pending') THEN NULL
               ELSE ?3 END,
             updated_at = ?3,
             version = version + 1
         WHERE id = ?1 AND source = 'agent' AND status = 'pending' AND version = ?4 AND expires_at > ?3`
      )
      .bind(id, actorId, iso, version)
  );
  const results = (await db.batch(statements)) as { meta?: { changes?: number } }[];
  const last = results[results.length - 1];
  if (Number(last?.meta?.changes ?? 0) !== 1) {
    const current = await loadBatch(db, id);
    const status = current ? effectiveStatus(current.row, iso) : "missing";
    if (status === "expired") return json({ error: "gone", reason: "batch_expired" }, 410);
    if (status !== "pending") return json({ error: "conflict", reason: `batch_${status}` }, 409);
    return json({ error: "conflict", reason: "stale_version", version: Number(current?.row.version ?? 0) }, 409);
  }
  const done = await loadBatch(db, id);
  if (!done) return json({ error: "server_error" }, 500);
  return json({ batch: await batchJson(db, done, iso) });
}
