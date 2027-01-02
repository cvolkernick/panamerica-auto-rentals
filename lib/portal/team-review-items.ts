/**
 * Team review-item routes for committed trip imports.
 *
 * Admin has no dedicated dismiss button. The Import page lists review items from
 * GET /api/portal/admin/imports/:id (importReviewPayload): unresolved rows in reviewItems,
 * rows whose detail JSON has a non-empty resolved_at in resolvedReviewItems. The table
 * import_review_items has no status columns. The only admin write that resolves a row is
 * POST /api/portal/admin/imports/reapply-parked, which stamps resolved_at and resolved_as
 * inside detail and also updates the trip. These team routes list and read the same rows,
 * and dismiss stamps the same resolution keys without touching trips, wheelbase_payments,
 * payouts, or any other money table.
 *
 *   GET  /api/portal/team/review-items?status=open&importId=&carId=
 *   GET  /api/portal/team/review-items/:id
 *   POST /api/portal/team/review-items/:id/dismiss   {"note":"..."}
 *
 * Full and read tokens may GET. Dismiss needs the full token. Guest detail is redacted
 * the same way as get_trip_import (allow-listed keys, emails and phones scrubbed).
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { REAPPLY_RESOLVED_KEY } from "./import-reapply";
import { redactTeamText } from "./team-guard";
import { scrubText, TEAM_IMPORT_DETAIL_KEYS } from "./team-trip-imports";

export const TEAM_REVIEW_ITEMS_PATH = "/review-items";

export function isTeamReviewItemPath(rest: string): boolean {
  return rest === TEAM_REVIEW_ITEMS_PATH || rest.startsWith(TEAM_REVIEW_ITEMS_PATH + "/");
}

const DISMISS_NOTE_KEY = "dismiss_note";
const DISMISS_AS = "dismissed";
const NOTE_MIN = 10;
const NOTE_MAX = 500;

const DETAIL_KEYS: ReadonlySet<string> = new Set<string>([...TEAM_IMPORT_DETAIL_KEYS, DISMISS_NOTE_KEY]);

type ReviewStatus = "open" | "dismissed" | "resolved";

type ReviewDbRow = {
  id: number;
  import_id: number;
  row_number: number | null;
  kind: string;
  external_trip_id: string | null;
  type_raw: string | null;
  detail: string;
  import_status: string;
  platform: string;
};

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function parseId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function parseDetail(raw: string): Record<string, string> {
  const detail: Record<string, string> = {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") detail[key] = value;
      }
    }
  } catch {
    // Unreadable detail is treated as empty, same as the admin review payload.
  }
  return detail;
}

function reviewStatus(detail: Record<string, string>): ReviewStatus {
  const stamp = detail[REAPPLY_RESOLVED_KEY];
  if (typeof stamp !== "string" || stamp.trim() === "") return "open";
  return detail.resolved_as === DISMISS_AS ? "dismissed" : "resolved";
}

function scrubDetail(detail: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (DETAIL_KEYS.has(key)) out[key] = scrubText(value);
  }
  return out;
}

async function carIdFor(db: PortalD1, row: ReviewDbRow): Promise<number | null> {
  if (!row.external_trip_id) return null;
  const line = await db
    .prepare(
      `SELECT car_id FROM trip_import_rows
       WHERE import_id = ? AND external_trip_id = ? AND car_id IS NOT NULL
       ORDER BY id LIMIT 1`
    )
    .bind(row.import_id, row.external_trip_id)
    .first<{ car_id: number }>();
  if (line?.car_id) return Number(line.car_id);
  const trip = await db
    .prepare(`SELECT car_id FROM trips WHERE platform = ? AND external_trip_id = ?`)
    .bind(row.platform, row.external_trip_id)
    .first<{ car_id: number }>();
  return trip?.car_id ? Number(trip.car_id) : null;
}

async function itemJson(db: PortalD1, row: ReviewDbRow) {
  const detail = parseDetail(row.detail);
  const status = reviewStatus(detail);
  return {
    id: Number(row.id),
    importId: Number(row.import_id),
    importStatus: row.import_status,
    platform: row.platform,
    rowNumber: row.row_number === null ? null : Number(row.row_number),
    kind: row.kind,
    externalTripId: row.external_trip_id,
    typeRaw: row.type_raw === null ? null : scrubText(row.type_raw),
    detail: scrubDetail(detail),
    status,
    carId: await carIdFor(db, row),
    resolvedAt: status === "open" ? null : detail[REAPPLY_RESOLVED_KEY] ?? null,
    resolvedAs: status === "open" ? null : detail.resolved_as ?? null,
    dismissNote: status === "dismissed" ? scrubText(detail[DISMISS_NOTE_KEY] ?? "") : null,
  };
}

const REVIEW_SELECT = `SELECT r.id, r.import_id, r.row_number, r.kind, r.external_trip_id, r.type_raw, r.detail,
         i.status AS import_status, i.platform
  FROM import_review_items r
  JOIN trip_imports i ON i.id = r.import_id`;

async function loadItem(db: PortalD1, id: number): Promise<ReviewDbRow | null> {
  return db.prepare(`${REVIEW_SELECT} WHERE r.id = ?`).bind(id).first<ReviewDbRow>();
}

/** True when team_write_log accepts trip_import.review_dismiss (migration 0054). */
export async function teamReviewDismissLogReady(db: PortalD1): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_write_log'")
      .bind()
      .first<{ sql: string | null }>();
    return typeof row?.sql === "string" && row.sql.includes("'trip_import.review_dismiss'");
  } catch {
    return false;
  }
}

function migrationPending(): Response {
  return json(
    {
      error: "conflict",
      reason: "migration_pending",
      detail: "Migration 0054 (trip_import.review_dismiss write-log action) is not applied yet. Nothing was saved.",
    },
    409
  );
}

async function listReviewItems(request: Request, db: PortalD1): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const statusRaw = params.get("status") ?? "open";
  if (statusRaw !== "open" && statusRaw !== "dismissed" && statusRaw !== "resolved" && statusRaw !== "all") {
    return validationError({ status: "Use open, dismissed, resolved, or all." });
  }
  const importRaw = params.get("importId");
  const importId = importRaw === null || importRaw === "" ? null : parseId(importRaw.trim());
  if (importRaw !== null && importRaw !== "" && importId === null) {
    return validationError({ importId: "Use an import id." });
  }
  const carRaw = params.get("carId");
  const carId = carRaw === null || carRaw === "" ? null : parseId(carRaw.trim());
  if (carRaw !== null && carRaw !== "" && carId === null) {
    return validationError({ carId: "Use a car id." });
  }

  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (importId !== null) {
    clauses.push("r.import_id = ?");
    binds.push(importId);
  }
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const result = await db
    .prepare(`${REVIEW_SELECT}${where} ORDER BY r.id`)
    .bind(...binds)
    .all<ReviewDbRow>();

  const items = [];
  for (const row of result.results) {
    const item = await itemJson(db, row);
    if (statusRaw !== "all" && item.status !== statusRaw) continue;
    if (carId !== null && item.carId !== carId) continue;
    items.push(item);
  }
  return json({ status: statusRaw, items });
}

async function getReviewItem(db: PortalD1, id: number): Promise<Response> {
  const row = await loadItem(db, id);
  if (!row) return notFound();
  return json({ item: await itemJson(db, row) });
}

function parseDismissNote(body: unknown): { ok: true; note: string } | { ok: false; response: Response } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, response: validationError({ body: "Send JSON with a note." }) };
  }
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => key !== "note");
  if (extra.length) return { ok: false, response: validationError({ body: "Only note is accepted." }) };
  if (typeof record.note !== "string") return { ok: false, response: validationError({ note: "Send a note." }) };
  const note = record.note.trim();
  if (note.length < NOTE_MIN || note.length > NOTE_MAX) {
    return { ok: false, response: validationError({ note: `Note must be ${NOTE_MIN} to ${NOTE_MAX} characters.` }) };
  }
  return { ok: true, note: redactTeamText(note) };
}

async function dismissReviewItem(request: Request, db: PortalD1, id: number, agent: string): Promise<Response> {
  if (!(await teamReviewDismissLogReady(db))) return migrationPending();
  const parsed = await readJson(request);
  if (!parsed.ok) return parsed.response;
  const note = parseDismissNote(parsed.value);
  if (!note.ok) return note.response;

  const row = await loadItem(db, id);
  if (!row) return notFound();
  if (row.import_status !== "committed") {
    return json({ error: "conflict", reason: "import_not_committed" }, 409);
  }

  const detail = parseDetail(row.detail);
  const status = reviewStatus(detail);
  if (status === "dismissed") {
    return json({ item: await itemJson(db, row), idempotent: true });
  }
  if (status === "resolved") {
    return json({ error: "conflict", reason: "resolved_otherwise", item: await itemJson(db, row) }, 409);
  }

  const stamp = new Date().toISOString();
  const nextDetailJson = JSON.stringify({
    ...detail,
    [REAPPLY_RESOLVED_KEY]: stamp,
    resolved_as: DISMISS_AS,
    [DISMISS_NOTE_KEY]: note.note,
  });
  const carId = await carIdFor(db, row);
  const before = { id, status: "open", detail: scrubDetail(detail) };
  const after = { id, status: "dismissed", resolvedAt: stamp, resolvedAs: DISMISS_AS, dismissNote: note.note };
  const update = db
    .prepare(`UPDATE import_review_items SET detail = ? WHERE id = ? AND detail = ?`)
    .bind(nextDetailJson, id, row.detail);
  // Insert the log row only when this statement's UPDATE actually changed the review item,
  // so a lost race cannot leave a log row without the status change (and the batch stays atomic).
  const log = db
    .prepare(
      `INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json)
       SELECT ?, 'trip_import.review_dismiss', ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM import_review_items WHERE id = ? AND detail = ?)`
    )
    .bind(agent, carId, id, JSON.stringify(before), JSON.stringify(after), id, nextDetailJson);

  if (typeof db.batch !== "function") return json({ error: "server_error" }, 500);
  const results = (await db.batch([update, log])) as { meta?: { changes?: number; last_row_id?: number } }[];
  const changes = Number(results[0]?.meta?.changes ?? 0);
  if (changes !== 1) {
    const current = await loadItem(db, id);
    if (!current) return notFound();
    const currentStatus = reviewStatus(parseDetail(current.detail));
    if (currentStatus === "dismissed") return json({ item: await itemJson(db, current), idempotent: true });
    if (currentStatus === "resolved") {
      return json({ error: "conflict", reason: "resolved_otherwise", item: await itemJson(db, current) }, 409);
    }
    return json({ error: "conflict", reason: "changed_since_read" }, 409);
  }

  const saved = await loadItem(db, id);
  if (!saved) return notFound();
  return json({
    item: await itemJson(db, saved),
    idempotent: false,
    writeLogId: Number(results[1]?.meta?.last_row_id ?? 0),
  });
}

/** Caller (team.ts) has already authorized the token and the agent name. */
export async function handleTeamReviewItems(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  agent: string,
  scope: "full" | "read"
): Promise<Response> {
  if (rest === TEAM_REVIEW_ITEMS_PATH) {
    if (method !== "GET") return methodNotAllowed("GET");
    return listReviewItems(request, db);
  }

  const dismiss = /^\/review-items\/([1-9]\d*)\/dismiss$/.exec(rest);
  if (dismiss) {
    const id = parseId(dismiss[1]);
    if (id === null) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    if (scope !== "full") return json({ error: "read_only_token", reason: "This token is read-only. Only GET is allowed." }, 403);
    return dismissReviewItem(request, db, id, agent);
  }

  const one = /^\/review-items\/([1-9]\d*)$/.exec(rest);
  if (one) {
    const id = parseId(one[1]);
    if (id === null) return notFound();
    if (method !== "GET") return methodNotAllowed("GET");
    return getReviewItem(db, id);
  }
  return notFound();
}
