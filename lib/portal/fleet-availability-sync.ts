/**
 * Fleet availability email sync (migration 0039, fleet_availability_bookings).
 *
 * Team route, full team token only for writes:
 *   POST /api/portal/team/fleet-availability/emails
 *     body { emails: [{ message_id, received_at, from, subject, body }] } (1-25 emails, Gmail message id + received
 *     ISO time + headers + plain-text body). Each email is parsed by lib/public/availability-email.ts and, when it is a
 *     Turo or Wheelbase booking, change or cancellation for a tracked Panamerica car, upserted by (source, external_id).
 *     Response: per-email outcome only (inserted, updated, stale, unchanged, ignored + reason) with slug, platform
 *     reservation id, status and dates. No renter name, phone, price or message text is stored or echoed.
 *   GET /api/portal/team/fleet-availability/bookings (full or read token): stored rows ending today or later.
 *
 * Idempotent: replaying the same emails changes nothing. A row only changes for an email received strictly later than
 * the one that last wrote it (a cancellation also wins a same-instant tie), so out-of-order delivery cannot undo a
 * newer change or cancellation. Separate from trips and money: nothing here reads or writes trips.
 *
 * Before migration 0039 is applied: 409 migration_pending, nothing read or written.
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import {
  parseAvailabilityEmail,
  type AvailabilityEvent,
  type IgnoreReason,
  type RawAvailabilityEmail,
} from "../public/availability-email";

export const FLEET_AVAILABILITY_TEAM_PREFIX = "/fleet-availability";
export const FLEET_AVAILABILITY_EMAILS_REST = "/fleet-availability/emails";
export const FLEET_AVAILABILITY_BOOKINGS_REST = "/fleet-availability/bookings";
export const FLEET_AVAILABILITY_TABLE = "fleet_availability_bookings";
export const MAX_EMAILS_PER_REQUEST = 25;
const MAX_BODY_CHARS = 30_000;

export function isTeamFleetAvailabilityPath(rest: string): boolean {
  return rest === FLEET_AVAILABILITY_TEAM_PREFIX || rest.startsWith(FLEET_AVAILABILITY_TEAM_PREFIX + "/");
}

export async function availabilityTableReady(db: PortalD1): Promise<boolean> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind(FLEET_AVAILABILITY_TABLE)
    .first<{ n: number }>();
  return Number(row?.n ?? 0) > 0;
}

export type StoredBooking = {
  fleet_slug: string;
  source: string;
  external_id: string;
  start_date: string | null;
  end_date: string | null;
  status: string;
  source_message_id: string;
  source_received_at: string;
};

export type IngestOutcome =
  | { outcome: "inserted" | "updated" | "stale" | "unchanged"; event: AvailabilityEvent }
  | { outcome: "ignored"; reason: IgnoreReason | "no_stored_reservation" };

/** Canonical received time (ISO, UTC, ms) so string comparison orders correctly; null when unparseable. */
export function canonicalReceivedAt(value: string): string | null {
  if (typeof value !== "string" || value.length > 64 || !/^\d{4}-\d{2}-\d{2}T/.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function isNewer(event: AvailabilityEvent, row: StoredBooking): boolean {
  if (event.receivedAt > row.source_received_at) return true;
  return event.receivedAt === row.source_received_at && event.status === "cancelled" && row.status !== "cancelled";
}

function sameContent(event: AvailabilityEvent, row: StoredBooking): boolean {
  return (
    row.status === event.status &&
    (event.fleetSlug === null || row.fleet_slug === event.fleetSlug) &&
    (event.startDate === null || row.start_date === event.startDate) &&
    (event.endDate === null || row.end_date === event.endDate)
  );
}

const UPSERT_SQL = `INSERT INTO fleet_availability_bookings
  (fleet_slug, source, external_id, start_date, end_date, status, source_message_id, source_received_at, ingested_by)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (source, external_id) DO UPDATE SET
  fleet_slug = excluded.fleet_slug,
  start_date = COALESCE(excluded.start_date, fleet_availability_bookings.start_date),
  end_date = COALESCE(excluded.end_date, fleet_availability_bookings.end_date),
  status = excluded.status,
  source_message_id = excluded.source_message_id,
  source_received_at = excluded.source_received_at,
  ingested_by = excluded.ingested_by,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE excluded.source_received_at > fleet_availability_bookings.source_received_at
   OR (excluded.source_received_at = fleet_availability_bookings.source_received_at
       AND excluded.status = 'cancelled' AND fleet_availability_bookings.status <> 'cancelled')`;

const CANCEL_BY_ID_SQL = `UPDATE fleet_availability_bookings SET
  status = 'cancelled',
  start_date = COALESCE(?, start_date),
  end_date = COALESCE(?, end_date),
  source_message_id = ?,
  source_received_at = ?,
  ingested_by = ?,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE source = ? AND external_id = ?
  AND (? > source_received_at OR (? = source_received_at AND status <> 'cancelled'))`;

/** Upsert one parsed event. The SQL guard repeats the newer-email rule, so a concurrent run can't regress a row. */
export async function ingestAvailabilityEvent(
  db: PortalD1,
  event: AvailabilityEvent,
  agent: string | null,
): Promise<IngestOutcome> {
  const existing = await db
    .prepare(
      `SELECT fleet_slug, source, external_id, start_date, end_date, status, source_message_id, source_received_at
       FROM fleet_availability_bookings WHERE source = ? AND external_id = ?`,
    )
    .bind(event.source, event.externalId)
    .first<StoredBooking>();

  if (event.fleetSlug === null) {
    // A cancellation that names no tracked car: only cancels a reservation already stored for a tracked car.
    if (!existing) return { outcome: "ignored", reason: "no_stored_reservation" };
    if (!isNewer(event, existing)) return { outcome: sameContent(event, existing) ? "unchanged" : "stale", event };
    await db
      .prepare(CANCEL_BY_ID_SQL)
      .bind(
        event.startDate,
        event.endDate,
        event.messageId,
        event.receivedAt,
        agent,
        event.source,
        event.externalId,
        event.receivedAt,
        event.receivedAt,
      )
      .run();
    return { outcome: "updated", event };
  }

  if (existing && !isNewer(event, existing)) {
    return { outcome: sameContent(event, existing) ? "unchanged" : "stale", event };
  }
  await db
    .prepare(UPSERT_SQL)
    .bind(
      event.fleetSlug,
      event.source,
      event.externalId,
      event.startDate,
      event.endDate,
      event.status,
      event.messageId,
      event.receivedAt,
      agent,
    )
    .run();
  return { outcome: existing ? "updated" : "inserted", event };
}

/** Parse + ingest a batch in received order (oldest first), so a booking and its cancellation in one batch settle right. */
export async function ingestAvailabilityEmails(
  db: PortalD1,
  emails: readonly RawAvailabilityEmail[],
  agent: string | null,
): Promise<{ messageId: string; result: IngestOutcome }[]> {
  const ordered = emails
    .map((email, index) => ({ email, index, at: canonicalReceivedAt(email.receivedAt) }))
    .sort((a, b) => ((a.at ?? "") < (b.at ?? "") ? -1 : (a.at ?? "") > (b.at ?? "") ? 1 : a.index - b.index));
  const out: { messageId: string; result: IngestOutcome; index: number }[] = [];
  for (const { email, index, at } of ordered) {
    if (!at) {
      out.push({ messageId: email.messageId, index, result: { outcome: "ignored", reason: "invalid_message" } });
      continue;
    }
    const parsed = parseAvailabilityEmail({ ...email, receivedAt: at });
    if (parsed.kind === "ignored") {
      out.push({ messageId: email.messageId, index, result: { outcome: "ignored", reason: parsed.reason } });
      continue;
    }
    out.push({ messageId: email.messageId, index, result: await ingestAvailabilityEvent(db, parsed.event, agent) });
  }
  return out.sort((a, b) => a.index - b.index).map(({ messageId, result }) => ({ messageId, result }));
}

function str(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** Validate the POST body into raw emails, or field errors. */
export function parseEmailBatch(
  value: unknown,
): { ok: true; emails: RawAvailabilityEmail[] } | { ok: false; fields: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, fields: { emails: "Send { emails: [...] }." } };
  const list = (value as { emails?: unknown }).emails;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_EMAILS_PER_REQUEST) {
    return { ok: false, fields: { emails: "Send 1-" + MAX_EMAILS_PER_REQUEST + " emails." } };
  }
  const emails: RawAvailabilityEmail[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const e = list[i] as Record<string, unknown> | null;
    if (!e || typeof e !== "object") return { ok: false, fields: { ["emails[" + i + "]"]: "Each email is an object." } };
    const messageId = str(e.message_id, 200);
    const receivedAt = str(e.received_at, 64);
    const from = str(e.from, 500);
    const subject = typeof e.subject === "string" && e.subject.length <= 1000 ? e.subject : null;
    const body = typeof e.body === "string" && e.body.length <= MAX_BODY_CHARS ? e.body : null;
    if (!messageId || !receivedAt || !from || subject === null || body === null) {
      return {
        ok: false,
        fields: {
          ["emails[" + i + "]"]:
            "Needs message_id, received_at (ISO), from, subject and body (plain text, up to " + MAX_BODY_CHARS + " chars).",
        },
      };
    }
    emails.push({ messageId, receivedAt, from, subject, body });
  }
  return { ok: true, emails };
}

function resultJson(messageId: string, result: IngestOutcome) {
  if (result.outcome === "ignored") return { message_id: messageId, outcome: "ignored", reason: result.reason };
  return {
    message_id: messageId,
    outcome: result.outcome,
    source: result.event.source,
    external_id: result.event.externalId,
    fleet_slug: result.event.fleetSlug,
    status: result.event.status,
    start_date: result.event.startDate,
    end_date: result.event.endDate,
  };
}

function migrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

/** Team routes under /fleet-availability. The caller (team.ts) has already checked the token scope. */
export async function handleTeamFleetAvailability(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  agent: string,
  scope: string,
): Promise<Response | null> {
  if (rest === FLEET_AVAILABILITY_EMAILS_REST) {
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (scope !== "full") return json({ error: "forbidden", reason: "fleet_availability_scope" }, 403);
    if (!(await availabilityTableReady(db))) return migrationPending();
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const batch = parseEmailBatch(body.value);
    if (!batch.ok) return validationError(batch.fields);
    const results = await ingestAvailabilityEmails(db, batch.emails, agent);
    const counts: Record<string, number> = {};
    for (const r of results) counts[r.result.outcome] = (counts[r.result.outcome] ?? 0) + 1;
    return json({ results: results.map((r) => resultJson(r.messageId, r.result)), counts });
  }
  if (rest === FLEET_AVAILABILITY_BOOKINGS_REST) {
    if (method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    if (scope !== "full" && scope !== "read") return json({ error: "forbidden", reason: "fleet_availability_scope" }, 403);
    if (!(await availabilityTableReady(db))) return migrationPending();
    const rows = await db
      .prepare(
        `SELECT fleet_slug, source, external_id, start_date, end_date, status, source_message_id, source_received_at
         FROM fleet_availability_bookings
         WHERE end_date IS NULL OR end_date >= ?
         ORDER BY fleet_slug, start_date, id LIMIT 500`,
      )
      .bind(todayEastern())
      .all<StoredBooking>();
    return json({ bookings: rows.results });
  }
  return null;
}
