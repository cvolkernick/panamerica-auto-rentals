/**
 * Team connector manager split history.
 *
 *   GET  /api/portal/team/managers/:id/splits
 *   POST /api/portal/team/managers/:id/splits  { rateBps, effectiveDate, note }
 *
 * Splits are the dated manager_share_rates rows (share_bps, effective_from). A trip
 * uses the rate in effect on its start date. POST appends a later rate; it never
 * edits an existing row, so earlier periods keep their old rate.
 *
 * GET: full or read token. Expense tokens 403 manager_money_scope. Payout tokens
 * never reach here (payout_token_scope). POST: full token only.
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import { getManager, isRealDate, MAX_SHARE_BPS } from "./managers";
import { nextMonth } from "./statement";
import { listLocks } from "./statement-locks";
import { noteLooksLikePii } from "./team-guard";
import { runLogged, teamActorId, writeLogStatement } from "./team-store";

type TeamSplitScope = "full" | "read" | "expense" | "payout" | "ops_payout";

const SPLITS_REST = /^\/managers\/([1-9]\d*)\/splits$/;
const NOTE_MAX = 500;

export type SplitHistoryRow = {
  id: number;
  share_bps: number;
  effective_from: string;
  created_at: string;
  created_by: number;
  note: string | null;
  actor: string | null;
};

export type SplitWrite = { rateBps: number; effectiveDate: string; note: string };

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function managerMoneyForbidden(): Response {
  return json(
    {
      error: "forbidden",
      reason: "manager_money_scope",
      detail: "Manager split history needs the full or read team token. Nothing was read.",
    },
    403
  );
}

function fullOnly(): Response {
  return json(
    {
      error: "forbidden",
      reason: "manager_split_scope",
      detail: "Adding a manager split needs the full team token. Nothing was saved.",
    },
    403
  );
}

function migrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingSplitColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:?\s*(\w+\.)?(note|actor)/i.test(message);
}

function isMissingSplitLog(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /CHECK constraint failed/i.test(message) && /team_write_log|action|car_id/i.test(message);
}

export function isTeamManagerSplitPath(rest: string): boolean {
  return SPLITS_REST.test(rest);
}

export function splitJson(row: SplitHistoryRow) {
  return {
    rate: Number(row.share_bps),
    effectiveDate: row.effective_from,
    createdAt: row.created_at,
    actor: row.actor && row.actor.trim() ? row.actor : `admin:${Number(row.created_by)}`,
    note: row.note,
  };
}

export function parseSplitCreate(body: unknown): { ok: true; value: SplitWrite } | { ok: false; fields: Record<string, string> } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const fields: Record<string, string> = {};
  let rateBps: number | undefined;
  if (typeof body.rateBps === "number") rateBps = body.rateBps;
  else if (typeof body.rateBps === "string" && /^\d+$/.test(body.rateBps.trim())) rateBps = Number(body.rateBps.trim());
  else fields.rateBps = "Enter the rate as whole basis points (5000 = 50%).";
  if (rateBps !== undefined && (!Number.isSafeInteger(rateBps) || rateBps < 0 || rateBps > MAX_SHARE_BPS)) {
    fields.rateBps = "Use 0 to 10000 basis points (0% to 100%).";
    rateBps = undefined;
  }
  if (!isRealDate(body.effectiveDate)) fields.effectiveDate = "Use a real date as YYYY-MM-DD.";
  let note: string | undefined;
  if (typeof body.note !== "string" || !body.note.trim()) fields.note = "Enter a note.";
  else {
    const text = body.note.trim().replace(/\s+/g, " ");
    if (text.length > NOTE_MAX) fields.note = `Use 1 to ${NOTE_MAX} characters.`;
    else if (noteLooksLikePii(text)) fields.note = "Leave out emails and phone numbers.";
    else note = text;
  }
  if (Object.keys(fields).length > 0 || rateBps === undefined || note === undefined || !isRealDate(body.effectiveDate)) {
    return { ok: false, fields };
  }
  return { ok: true, value: { rateBps, effectiveDate: body.effectiveDate, note } };
}

/** First day of the current open month. Past months, and any month locked for this manager, are closed. */
export async function openPeriodStart(db: PortalD1, managerId: number, today = todayEastern()): Promise<string> {
  const locked = new Set((await listLocks(db, "manager", managerId)).map((lock) => lock.month));
  let month = today.slice(0, 7);
  while (locked.has(month)) month = nextMonth(month);
  return `${month}-01`;
}

export function splitWriteError(
  rates: { share_bps: number; effective_from: string }[],
  write: SplitWrite,
  openStart: string,
  lockedMonths: ReadonlySet<string>
): Record<string, string> | null {
  const month = write.effectiveDate.slice(0, 7);
  if (write.effectiveDate < openStart || lockedMonths.has(month) || month < openStart.slice(0, 7)) {
    return {
      effectiveDate:
        lockedMonths.has(month) || month < openStart.slice(0, 7)
          ? `That date is in a closed period. Use ${openStart} or later. Earlier periods keep their rate.`
          : `Use ${openStart} or later, the first day of the current open period. Past share is never re-rated.`,
    };
  }
  const latest = rates.map((rate) => rate.effective_from).sort().pop();
  if (latest && write.effectiveDate <= latest) {
    return {
      effectiveDate:
        write.effectiveDate === latest
          ? `A rate already starts on ${latest}.`
          : `Use a date after ${latest}, the latest rate. Past share is never re-rated.`,
    };
  }
  return null;
}

async function listSplitRows(db: PortalD1, managerId: number): Promise<SplitHistoryRow[]> {
  try {
    const result = await db
      .prepare(
        `SELECT id, share_bps, effective_from, created_at, created_by, note, actor
           FROM manager_share_rates WHERE manager_id = ? ORDER BY effective_from, id`
      )
      .bind(managerId)
      .all<SplitHistoryRow>();
    return result.results;
  } catch (error) {
    if (!isMissingSplitColumn(error)) throw error;
    const result = await db
      .prepare(
        `SELECT id, share_bps, effective_from, created_at, created_by
           FROM manager_share_rates WHERE manager_id = ? ORDER BY effective_from, id`
      )
      .bind(managerId)
      .all<Omit<SplitHistoryRow, "note" | "actor">>();
    return result.results.map((row) => ({ ...row, note: null, actor: null }));
  }
}

async function splitSchemaReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT note, actor FROM manager_share_rates LIMIT 0`).bind().all();
    const row = await db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_write_log'`)
      .bind()
      .first<{ sql: string }>();
    return Boolean(row?.sql && row.sql.includes("manager_split.create"));
  } catch (error) {
    if (isMissingSplitColumn(error)) return false;
    throw error;
  }
}

async function historyJson(db: PortalD1, managerId: number) {
  const rows = await listSplitRows(db, managerId);
  return { managerId, splits: rows.map(splitJson) };
}

async function postSplit(request: Request, db: PortalD1, managerId: number, agent: string): Promise<Response> {
  if (!(await splitSchemaReady(db))) return migrationPending();
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseSplitCreate(body.value);
  if (!parsed.ok) return validationError(parsed.fields);

  const rows = await listSplitRows(db, managerId);
  const identical = rows.find(
    (row) => Number(row.share_bps) === parsed.value.rateBps && row.effective_from === parsed.value.effectiveDate
  );
  if (identical) {
    return json({ managerId, split: splitJson(identical), unchanged: true });
  }

  const today = todayEastern();
  const locks = await listLocks(db, "manager", managerId);
  const lockedMonths = new Set(locks.map((lock) => lock.month));
  const openStart = await openPeriodStart(db, managerId, today);
  const blocked = splitWriteError(rows, parsed.value, openStart, lockedMonths);
  if (blocked) return validationError(blocked);

  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error" }, 500);

  const before = { managerId, splits: rows.map(splitJson) };
  const afterSplit = {
    rate: parsed.value.rateBps,
    effectiveDate: parsed.value.effectiveDate,
    actor: agent,
    note: parsed.value.note,
  };
  try {
    const ids = await runLogged(
      db,
      db
        .prepare(
          `INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by, note, actor)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(managerId, parsed.value.rateBps, parsed.value.effectiveDate, actorId, parsed.value.note, agent),
      writeLogStatement(db, {
        agentName: agent,
        action: "manager_split.create",
        carId: null,
        entityId: "last_insert",
        before,
        after: { managerId, split: afterSplit, note: parsed.value.note },
      })
    );
    const created = (await listSplitRows(db, managerId)).find((row) => Number(row.id) === ids[0]);
    if (!created) return json({ error: "server_error" }, 500);
    return json({ managerId, split: splitJson(created), writeLogId: ids[1] }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE/i.test(message)) {
      const again = (await listSplitRows(db, managerId)).find(
        (row) => Number(row.share_bps) === parsed.value.rateBps && row.effective_from === parsed.value.effectiveDate
      );
      if (again) return json({ managerId, split: splitJson(again), unchanged: true });
      return validationError({ effectiveDate: `A rate already starts on ${parsed.value.effectiveDate}.` });
    }
    if (isMissingSplitColumn(error) || isMissingSplitLog(error)) return migrationPending();
    throw error;
  }
}

export async function routeTeamManagerSplits(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  scope: TeamSplitScope,
  agent: string
): Promise<Response | null> {
  const match = SPLITS_REST.exec(rest);
  if (!match) return null;
  if (scope !== "full" && scope !== "read") return managerMoneyForbidden();
  const id = Number(match[1]);
  const manager = await getManager(db, id);
  if (!manager) return json({ error: "manager_not_found" }, 404);
  if (method === "GET") return json(await historyJson(db, id));
  if (method === "POST") {
    if (scope !== "full") return fullOnly();
    return postSplit(request, db, id, agent);
  }
  return methodNotAllowed("GET, POST");
}
