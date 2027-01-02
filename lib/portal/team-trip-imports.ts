/**
 * Team trip import routes (headless Trip Import for Helm's Friday pre-payout routine):
 *
 *   POST /api/portal/team/imports                              stage a preview (Wheelbase: reservations + transactions; Turo: one file)
 *   GET  /api/portal/team/imports/:id                          the review payload of a staged, committed or discarded import
 *   POST /api/portal/team/imports/:id/rows/:rowId/match        {"carId": n}: match an unmatched or ambiguous row to a car
 *   POST /api/portal/team/imports/:id/rows/:rowId/skip         leave a row out of the commit
 *   POST /api/portal/team/imports/:id/rows/:rowId/discard      delete an invalid row from the preview
 *   POST /api/portal/team/imports/:id/commit                   write the matched rows as trips (idempotent upsert)
 *   POST /api/portal/team/imports/:id/discard                  drop the whole preview
 *
 * Full team token (PORTAL_TEAM_TOKEN) only. team.ts refuses every other token before D1: read and expense tokens
 * 403 trip_import_scope (a read POST is 403 read_only_token first), payout and ops payout tokens 403
 * payout_token_scope. Everything below is the same pipeline the admin Import page uses (createImportPreview,
 * assignImportLine, skipImportLine, discardImportLine, commitTripImport, discardTripImport) with all of its
 * guards: 409 unresolved_rows, 409 bad_row, 409 import_closed, closed-period and retired-car skipping, upserts
 * on (platform, external_trip_id), Wheelbase payments that never delete or zero stored rows.
 *
 * Guest data never leaves: the mappers already drop guest columns, and every response here also goes through
 * teamImportPayload(), which keeps only allow-listed review-detail keys and redacts any email or phone number
 * left in a free-text value (filename, row error, review detail).
 *
 * Every POST writes one team_write_log row (trip_import.*, entity_id = the import id, car_id NULL except a row
 * match) after the step succeeds. Migration 0032 adds those actions; until it is applied every POST answers
 * 409 migration_pending before anything is staged or written.
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { RESERVATION_DETAIL_KEYS, TRANSACTION_DETAIL_KEYS } from "./import/wheelbase";
import { REAPPLY_RESOLVED_KEY } from "./import-reapply";
import { carIdFromBody, readImportUpload } from "./money-routes";
import {
  assignImportLine,
  commitTripImport,
  discardImportLine,
  discardTripImport,
  importReviewPayload,
  skipImportLine,
} from "./money-store";
import { createImportPreview } from "./import/service";
import { teamActorId, writeLogStatement, type TeamAction } from "./team-store";

export const TEAM_IMPORTS_PATH = "/imports";

export function isTeamImportPath(rest: string): boolean {
  return rest === TEAM_IMPORTS_PATH || rest.startsWith(TEAM_IMPORTS_PATH + "/");
}

type ReviewPayload = NonNullable<Awaited<ReturnType<typeof importReviewPayload>>>;

/** Review-detail keys a team response may carry. Anything else (a future guest column) is dropped. */
export const TEAM_IMPORT_DETAIL_KEYS: ReadonlySet<string> = new Set<string>([
  ...TRANSACTION_DETAIL_KEYS,
  ...RESERVATION_DETAIL_KEYS,
  "bookingId",
  "reason",
  REAPPLY_RESOLVED_KEY,
  "resolved_as",
  "dismiss_note",
]);

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// US-style phone numbers with separators or parentheses, optionally +1. Leaves dates, amounts and ids alone.
const PHONE = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g;
const REDACTED = "[redacted]";

export function scrubText(value: string): string {
  return value.replace(EMAIL, REDACTED).replace(PHONE, REDACTED);
}

function scrubNullable(value: string | null): string | null {
  return value === null ? null : scrubText(value);
}

function scrubDetail(detail: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (TEAM_IMPORT_DETAIL_KEYS.has(key)) out[key] = scrubText(value);
  }
  return out;
}

async function storedTrips(db: PortalD1, platform: string, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  const found = new Set<string>();
  for (let i = 0; i < unique.length; i += 80) {
    const part = unique.slice(i, i + 80);
    const result = await db
      .prepare(
        "SELECT external_trip_id, import_id FROM trips WHERE platform = ? AND external_trip_id IN (" +
          part.map(() => "?").join(", ") +
          ")"
      )
      .bind(platform, ...part)
      .all<{ external_trip_id: string; import_id: number | null }>();
    for (const row of result.results) found.add(row.external_trip_id);
  }
  return found;
}

/**
 * The admin review payload made safe for the team connector, plus alreadyImported per row: true when a trip
 * with the same platform and external id is already stored (a commit updates it in place instead of adding
 * one). For a committed import that includes its own rows.
 */
export async function teamImportPayload(db: PortalD1, payload: ReviewPayload) {
  const tripIds = payload.rows.map((row) => row.externalTripId).filter((id): id is string => !!id);
  const stored = await storedTrips(db, payload.import.platform, tripIds);
  const row = (line: ReviewPayload["rows"][number]) => ({
    ...line,
    error: scrubNullable(line.error),
    alreadyImported: line.externalTripId ? stored.has(line.externalTripId) : false,
  });
  const review = (item: ReviewPayload["reviewItems"][number]) => ({
    ...item,
    typeRaw: scrubNullable(item.typeRaw),
    detail: scrubDetail(item.detail),
  });
  const rows = payload.rows.map(row);
  const alreadyImported = rows.filter((line) => line.alreadyImported).length;
  return {
    importId: payload.import.id,
    import: {
      ...payload.import,
      filename: scrubText(payload.import.filename ?? ""),
      counts: { ...payload.import.counts, alreadyImported, new: rows.length - alreadyImported },
    },
    rows,
    unmatched: rows.filter((line) => line.matchStatus === "unmatched"),
    ambiguous: rows.filter((line) => line.matchStatus === "ambiguous"),
    invalid: rows.filter((line) => line.matchStatus === "invalid"),
    alreadyImported: rows.filter((line) => line.alreadyImported),
    reviewItems: payload.reviewItems.map(review),
    resolvedReviewItems: payload.resolvedReviewItems.map(review),
    resolvedCount: payload.resolvedCount,
    // True when commit would be accepted now: no unmatched or ambiguous row left and the import is a preview.
    readyToCommit:
      payload.import.status === "preview" && !rows.some((l) => l.matchStatus === "unmatched" || l.matchStatus === "ambiguous"),
  };
}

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

function migrationPending(): Response {
  return json(
    {
      error: "migration_pending",
      reason: "Migration 0032 (trip_import write-log actions) is not applied yet. Nothing was staged or saved.",
    },
    409
  );
}

/** True when team_write_log accepts trip_import.* rows (migration 0032). Read-only probe of the schema. */
export async function teamImportLogReady(db: PortalD1): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_write_log'")
      .bind()
      .first<{ sql: string | null }>();
    return typeof row?.sql === "string" && row.sql.includes("'trip_import.commit'");
  } catch {
    return false;
  }
}

async function logImport(
  db: PortalD1,
  agent: string,
  action: TeamAction,
  importId: number,
  after: unknown,
  carId: number | null = null
): Promise<number> {
  const result = (await writeLogStatement(db, {
    agentName: agent,
    action,
    carId,
    entityId: importId,
    before: null,
    after,
  }).run()) as { meta?: { last_row_id?: number } };
  return Number(result?.meta?.last_row_id ?? 0);
}

async function reviewResponse(db: PortalD1, importId: number, extra: Record<string, unknown> = {}, status = 200) {
  const payload = await importReviewPayload(db, importId);
  if (!payload) return notFound();
  return json({ ...(await teamImportPayload(db, payload)), ...extra }, status);
}

function countsFor(payload: ReviewPayload) {
  return { platform: payload.import.platform, status: payload.import.status, counts: payload.import.counts };
}

/** Caller (team.ts) has already authorized the full team token and the agent name. */
export async function handleTeamImports(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  agent: string
): Promise<Response> {
  if (rest === TEAM_IMPORTS_PATH) {
    if (method !== "POST") return methodNotAllowed("POST");
    if (!(await teamImportLogReady(db))) return migrationPending();
    const actorId = await teamActorId(db);
    if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
    const upload = await readImportUpload(request);
    if (!upload.ok) return upload.response;
    const created = await createImportPreview(db, actorId, upload.upload);
    if (!created.ok) {
      if (created.error === "server_error") return json({ error: "server_error" }, created.status);
      return validationError({ file: created.error });
    }
    const importId = created.payload.import.id;
    const writeLogId = await logImport(db, agent, "trip_import.preview", importId, countsFor(created.payload));
    return json({ ...(await teamImportPayload(db, created.payload)), writeLogId }, 201);
  }

  const rowAction = /^\/imports\/([1-9]\d*)\/rows\/([1-9]\d*)\/(match|skip|discard)$/.exec(rest);
  if (rowAction) {
    const importId = parseId(rowAction[1]);
    const rowId = parseId(rowAction[2]);
    const action = rowAction[3] as "match" | "skip" | "discard";
    if (importId === null || rowId === null) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    if (!(await teamImportLogReady(db))) return migrationPending();
    if (action === "match") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const carId = carIdFromBody(body.value);
      if (carId === null) return validationError({ carId: "Choose a car." });
      const actorId = await teamActorId(db);
      if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
      const result = await assignImportLine(db, importId, rowId, carId, actorId);
      if (result === "missing") return notFound();
      if (result === "car") return validationError({ carId: "Car not found." });
      if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
      const writeLogId = await logImport(db, agent, "trip_import.row_match", importId, { importId, rowId, carId }, carId);
      return reviewResponse(db, importId, { writeLogId });
    }
    const result = action === "skip" ? await skipImportLine(db, importId, rowId) : await discardImportLine(db, importId, rowId);
    if (result === "missing") return notFound();
    if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
    if (result === "not_invalid") return json({ error: "conflict", reason: "not_invalid" }, 409);
    const writeLogId = await logImport(
      db,
      agent,
      action === "skip" ? "trip_import.row_skip" : "trip_import.row_discard",
      importId,
      { importId, rowId }
    );
    return reviewResponse(db, importId, { writeLogId });
  }

  const commit = /^\/imports\/([1-9]\d*)\/commit$/.exec(rest);
  if (commit) {
    const importId = parseId(commit[1]);
    if (importId === null) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    if (!(await teamImportLogReady(db))) return migrationPending();
    const actorId = await teamActorId(db);
    if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
    const result = await commitTripImport(db, importId, actorId);
    if (result === "missing") return notFound();
    if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
    if (result === "unresolved") return json({ error: "conflict", reason: "unresolved_rows" }, 409);
    if (result === "bad_row") return json({ error: "conflict", reason: "bad_row" }, 409);
    const summary = {
      inserted: result.inserted,
      updated: result.updated,
      skipped: result.skippedInvalid + result.skippedClosedPeriod.length,
      skippedInvalid: result.skippedInvalid,
      skippedClosedPeriod: result.skippedClosedPeriod.length,
    };
    const writeLogId = await logImport(db, agent, "trip_import.commit", importId, { importId, ...summary });
    return reviewResponse(db, importId, { summary, skippedClosedPeriod: result.skippedClosedPeriod, writeLogId });
  }

  const discard = /^\/imports\/([1-9]\d*)\/discard$/.exec(rest);
  if (discard) {
    const importId = parseId(discard[1]);
    if (importId === null) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    if (!(await teamImportLogReady(db))) return migrationPending();
    const result = await discardTripImport(db, importId);
    if (result === "missing") return notFound();
    if (result === "closed") return json({ error: "conflict", reason: "import_closed" }, 409);
    const writeLogId = await logImport(db, agent, "trip_import.discard", importId, { importId });
    return reviewResponse(db, importId, { writeLogId });
  }

  const one = /^\/imports\/([1-9]\d*)$/.exec(rest);
  if (one) {
    const importId = parseId(one[1]);
    if (importId === null) return notFound();
    if (method !== "GET") return methodNotAllowed("GET");
    return reviewResponse(db, importId);
  }
  return notFound();
}
