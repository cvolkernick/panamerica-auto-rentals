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
import { noteLooksLikePii, redactTeamText } from "./team-guard";
import { teamActorId } from "./team-store";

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

function redactOrNull(value: string | null): string | null {
  return value == null ? null : redactTeamText(value);
}

export function splitJson(row: SplitHistoryRow) {
  const actor = row.actor && row.actor.trim() ? row.actor : `admin:${Number(row.created_by)}`;
  return {
    rate: Number(row.share_bps),
    effectiveDate: row.effective_from,
    createdAt: row.created_at,
    actor: redactTeamText(actor),
    note: redactOrNull(row.note),
  };
}

export function parseSplitCreate(body: unknown): { ok: true; value: SplitWrite } | { ok: false; fields: Record<string, string> } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const fields: Record<string, string> = {};
  let rateBps: number | undefined;
  if (typeof body.rateBps === "number") rateBps = body.rateBps;
  else fields.rateBps = "Enter the rate as a JSON integer of basis points (5000 = 50%).";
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

type PrepaidWarning = { tripCount: number; months: string[]; detail: string };

/** Trips starting on or after the new rate whose deposits already landed in an earlier month. */
async function prepaidDepositWarning(db: PortalD1, managerId: number, effectiveDate: string): Promise<PrepaidWarning | null> {
  try {
    const result = await db
      .prepare(
        `SELECT DISTINCT substr(p.deposit_date, 1, 7) AS month, t.id AS trip_id
           FROM trips t
           JOIN car_manager_assignments a
             ON a.car_id = t.car_id AND a.manager_id = ?
            AND t.start_date >= a.start_date
            AND (a.end_date IS NULL OR t.start_date < a.end_date)
           JOIN wheelbase_payments p
             ON t.platform = 'wheelbase' AND p.booking_id = t.external_trip_id
          WHERE t.start_date >= ?
            AND p.deposit_date IS NOT NULL
            AND substr(p.deposit_date, 1, 7) < substr(?, 1, 7)
          ORDER BY month, trip_id`
      )
      .bind(managerId, effectiveDate, effectiveDate)
      .all<{ month: string; trip_id: number }>();
    if (result.results.length === 0) return null;
    const tripIds = new Set(result.results.map((row) => Number(row.trip_id)));
    const months = [...new Set(result.results.map((row) => row.month))].sort();
    return {
      tripCount: tripIds.size,
      months,
      detail:
        `${tripIds.size} trip${tripIds.size === 1 ? "" : "s"} starting on or after ${effectiveDate} already ${tripIds.size === 1 ? "has" : "have"} deposits in ${months.join(", ")}. Those earlier-month statement amounts will shift, or land as an adjustment if that month is locked.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table:\s*(main\.)?wheelbase_payments/i.test(message)) return null;
    throw error;
  }
}

function changesOf(result: unknown): number {
  const meta = (result as { meta?: { changes?: unknown } } | null)?.meta;
  return Number(meta?.changes ?? 0);
}

function lastIdOf(result: unknown): number {
  const meta = (result as { meta?: { last_row_id?: unknown } } | null)?.meta;
  return Number(meta?.last_row_id ?? 0);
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

  const warning = await prepaidDepositWarning(db, managerId, parsed.value.effectiveDate);
  const before = { managerId, splits: rows.map(splitJson) };
  const afterSplit = {
    rate: parsed.value.rateBps,
    effectiveDate: parsed.value.effectiveDate,
    actor: redactTeamText(agent),
    note: redactTeamText(parsed.value.note),
  };
  if (typeof db.batch !== "function") throw new Error("d1_batch_unavailable");
  try {
    // The latest-rate check is inside the INSERT, so two writers cannot both append.
    // The audit row is written only when that INSERT changed a row.
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by, note, actor)
           SELECT ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM manager_share_rates WHERE manager_id = ? AND effective_from >= ?
            )`
        )
        .bind(
          managerId,
          parsed.value.rateBps,
          parsed.value.effectiveDate,
          actorId,
          parsed.value.note,
          agent,
          managerId,
          parsed.value.effectiveDate
        ),
      db
        .prepare(
          `INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json)
           SELECT ?, 'manager_split.create', NULL, last_insert_rowid(), ?, ?
            WHERE changes() = 1`
        )
        .bind(agent, JSON.stringify(before), JSON.stringify({ managerId, split: afterSplit, note: afterSplit.note })),
    ]);
    if (changesOf(results[0]) !== 1) {
      const again = (await listSplitRows(db, managerId)).find(
        (row) => Number(row.share_bps) === parsed.value.rateBps && row.effective_from === parsed.value.effectiveDate
      );
      if (again) return json({ managerId, split: splitJson(again), unchanged: true, ...(warning ? { warning } : {}) });
      return json(
        {
          error: "conflict",
          reason: "rate_changed",
          fields: { effectiveDate: "A later rate was saved first. Reload the split history and try again." },
        },
        409
      );
    }
    const created = (await listSplitRows(db, managerId)).find((row) => Number(row.id) === lastIdOf(results[0]));
    if (!created) return json({ error: "server_error" }, 500);
    return json(
      { managerId, split: splitJson(created), writeLogId: lastIdOf(results[1]), ...(warning ? { warning } : {}) },
      201
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE/i.test(message)) {
      const again = (await listSplitRows(db, managerId)).find(
        (row) => Number(row.share_bps) === parsed.value.rateBps && row.effective_from === parsed.value.effectiveDate
      );
      if (again) return json({ managerId, split: splitJson(again), unchanged: true });
      return json(
        {
          error: "conflict",
          reason: "rate_changed",
          fields: { effectiveDate: `A rate already starts on ${parsed.value.effectiveDate}.` },
        },
        409
      );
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
