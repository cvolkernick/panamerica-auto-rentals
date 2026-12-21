/**
 * Car blocks (FE-156): service days and calendar blocking for one car. Un-held by Chris on Dec 21, 2026
 * (previously on hold, Dec 6 #7). Stored in car_blocks (migration 0044, additive).
 *
 *   GET    /api/portal/admin/cars/:carId/blocks[?from=YYYY-MM-DD&to=YYYY-MM-DD]   admin: list
 *   POST   /api/portal/admin/cars/:carId/blocks                                  admin (session + CSRF): create
 *   DELETE /api/portal/admin/cars/:carId/blocks/:blockId                         admin (session + CSRF): remove
 *   GET    /api/portal/team/cars/:carId/blocks[?from=&to=]                        full, read or expense token: list
 *   POST   /api/portal/team/cars/:carId/blocks                                   full token: create
 *   DELETE /api/portal/team/cars/:carId/blocks/:blockId                          full token: remove
 *
 * Body (POST): { startDate, endDate?, kind, reason?, note?, maintenanceItemId? }. endDate defaults to startDate
 * (single-day block). Dates are YYYY-MM-DD and endDate >= startDate. kind is "service" or "blocked".
 * A maintenanceItemId must be a maintenance item of the same car.
 *
 * Team writes land in team_write_log as "car.update" (the action list is a CHECK constraint; the photo routes log the
 * same way) with the block under "carBlock" in before/after. Admin writes are recorded on the row (created_by, source).
 *
 * Before 0044 is applied, lists answer an empty list (blocksAvailable: false) and writes answer
 * 503 car_blocks_unavailable migration_pending.
 */
import type { PortalD1 } from "./d1";
import { getCarById } from "./db";
import { json, readJson, validationError } from "./http";
import { isMissingSchema } from "./receipts";
import { runLogged, teamActorId, writeLogStatement } from "./team-store";
import type { UtilizationBlock, UtilizationBlockKind } from "./utilization";

export const ADMIN_CAR_BLOCKS_PATH = /^\/api\/portal\/admin\/cars\/([1-9]\d*)\/blocks(?:\/([1-9]\d*))?$/;
export const TEAM_CAR_BLOCKS_REST = /^\/cars\/([1-9]\d*)\/blocks(?:\/([1-9]\d*))?$/;

export const MAX_BLOCK_REASON = 200;
export const MAX_BLOCK_NOTE = 1000;
/** Longest block accepted, inclusive days (about two years). */
export const MAX_BLOCK_DAYS = 731;

export type CarBlockRow = {
  id: number;
  car_id: number;
  start_date: string;
  end_date: string;
  kind: UtilizationBlockKind;
  reason: string | null;
  note: string | null;
  maintenance_item_id: number | null;
  source: "admin" | "connector";
  agent_name: string | null;
  created_by: number;
  created_at: string;
};

export type CarBlockJson = {
  id: number;
  carId: number;
  startDate: string;
  endDate: string;
  kind: UtilizationBlockKind;
  reason: string | null;
  note: string | null;
  maintenanceItemId: number | null;
  source: "admin" | "connector";
  agentName: string | null;
  createdAt: string;
};

const COLUMNS =
  "id, car_id, start_date, end_date, kind, reason, note, maintenance_item_id, source, agent_name, created_by, created_at";

export function carBlockJson(row: CarBlockRow): CarBlockJson {
  return {
    id: Number(row.id),
    carId: Number(row.car_id),
    startDate: row.start_date,
    endDate: row.end_date,
    kind: row.kind,
    reason: row.reason ?? null,
    note: row.note ?? null,
    maintenanceItemId: row.maintenance_item_id === null || row.maintenance_item_id === undefined ? null : Number(row.maintenance_item_id),
    source: row.source,
    agentName: row.agent_name ?? null,
    createdAt: row.created_at,
  };
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function migrationPending(): Response {
  return json({ error: "car_blocks_unavailable", reason: "migration_pending" }, 503);
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date written as YYYY-MM-DD. */
export function isBlockDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000 || y > 2100) return false;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function dayNumber(iso: string): number {
  return Math.round(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 86_400_000);
}

export type CarBlockInput = {
  startDate: string;
  endDate: string;
  kind: UtilizationBlockKind;
  reason: string | null;
  note: string | null;
  maintenanceItemId: number | null;
};

function cleanText(value: unknown, max: number, field: string, fields: Record<string, string>): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fields[field] = "Use text.";
    return undefined;
  }
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (text.length > max) {
    fields[field] = "Use at most " + max + " characters.";
    return undefined;
  }
  return text;
}

/** Validates a create body. Accepts camelCase (portal) and snake_case (connector) keys. */
export function parseCarBlockInput(body: unknown): { ok: true; value: CarBlockInput } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const b = body as Record<string, unknown>;
  const pick = (camel: string, snake: string) => (b[camel] !== undefined ? b[camel] : b[snake]);
  const startDate = pick("startDate", "start_date");
  let endDate = pick("endDate", "end_date");
  const kind = b.kind;
  if (!isBlockDate(startDate)) fields.startDate = "Use a real date as YYYY-MM-DD.";
  if (endDate === undefined || endDate === null || endDate === "") endDate = startDate;
  if (!isBlockDate(endDate)) fields.endDate = "Use a real date as YYYY-MM-DD.";
  if (!fields.startDate && !fields.endDate) {
    if ((endDate as string) < (startDate as string)) fields.endDate = "The end date cannot be before the start date.";
    else if (dayNumber(endDate as string) - dayNumber(startDate as string) + 1 > MAX_BLOCK_DAYS) {
      fields.endDate = "A block can cover at most " + MAX_BLOCK_DAYS + " days.";
    }
  }
  if (kind !== "service" && kind !== "blocked") fields.kind = "Use service or blocked.";
  const reason = cleanText(b.reason, MAX_BLOCK_REASON, "reason", fields);
  const note = cleanText(b.note, MAX_BLOCK_NOTE, "note", fields);
  const rawItem = pick("maintenanceItemId", "maintenance_item_id");
  let maintenanceItemId: number | null = null;
  if (rawItem !== undefined && rawItem !== null && rawItem !== "") {
    const n = typeof rawItem === "string" && /^[1-9]\d*$/.test(rawItem) ? Number(rawItem) : rawItem;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) fields.maintenanceItemId = "Use a maintenance item id.";
    else maintenanceItemId = n;
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return {
    ok: true,
    value: {
      startDate: startDate as string,
      endDate: endDate as string,
      kind: kind as UtilizationBlockKind,
      reason: reason ?? null,
      note: note ?? null,
      maintenanceItemId,
    },
  };
}

/** Blocks for one car, optionally only those overlapping [from, to]. null when 0044 is not applied. */
export async function listCarBlocks(
  db: PortalD1,
  carId: number,
  range: { from?: string | null; to?: string | null } = {}
): Promise<CarBlockRow[] | null> {
  const where = ["car_id = ?"];
  const values: unknown[] = [carId];
  if (range.to) {
    where.push("start_date <= ?");
    values.push(range.to);
  }
  if (range.from) {
    where.push("end_date >= ?");
    values.push(range.from);
  }
  try {
    return (
      await db
        .prepare("SELECT " + COLUMNS + " FROM car_blocks WHERE " + where.join(" AND ") + " ORDER BY start_date, id")
        .bind(...values)
        .all<CarBlockRow>()
    ).results;
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}

/** Utilization blocks for one car (both dates inclusive). Empty before 0044. */
export async function utilizationBlocksForCar(db: PortalD1, carId: number): Promise<UtilizationBlock[]> {
  const rows = await listCarBlocks(db, carId);
  return (rows ?? []).map((row) => ({ startDate: row.start_date, endDate: row.end_date, kind: row.kind }));
}

export type OwnerCarBlock = UtilizationBlock & { carId: number };

/** Utilization blocks for several cars, with car ids. Empty before 0044. */
export async function utilizationBlocksForCars(db: PortalD1, carIds: readonly number[]): Promise<OwnerCarBlock[]> {
  if (carIds.length === 0) return [];
  try {
    const rows = (
      await db
        .prepare(
          "SELECT car_id, start_date, end_date, kind FROM car_blocks WHERE car_id IN (" +
            carIds.map(() => "?").join(", ") +
            ") ORDER BY car_id, start_date, id"
        )
        .bind(...carIds)
        .all<{ car_id: number; start_date: string; end_date: string; kind: UtilizationBlockKind }>()
    ).results;
    return rows.map((row) => ({ carId: Number(row.car_id), startDate: row.start_date, endDate: row.end_date, kind: row.kind }));
  } catch (error) {
    if (isMissingSchema(error)) return [];
    throw error;
  }
}

async function getCarBlock(db: PortalD1, carId: number, blockId: number): Promise<CarBlockRow | null> {
  return db
    .prepare("SELECT " + COLUMNS + " FROM car_blocks WHERE id = ? AND car_id = ?")
    .bind(blockId, carId)
    .first<CarBlockRow>();
}

type BlockActor = { kind: "admin"; actorId: number } | { kind: "team"; agent: string };

function rangeFromQuery(request: Request): { ok: true; from: string | null; to: string | null } | { ok: false; response: Response } {
  const params = new URL(request.url).searchParams;
  const fields: Record<string, string> = {};
  const from = params.get("from");
  const to = params.get("to");
  if (from !== null && from !== "" && !isBlockDate(from)) fields.from = "Use a real date as YYYY-MM-DD.";
  if (to !== null && to !== "" && !isBlockDate(to)) fields.to = "Use a real date as YYYY-MM-DD.";
  if (Object.keys(fields).length > 0) return { ok: false, response: validationError(fields) };
  return { ok: true, from: from || null, to: to || null };
}

async function listResponse(request: Request, db: PortalD1, carId: number): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const range = rangeFromQuery(request);
  if (!range.ok) return range.response;
  const rows = await listCarBlocks(db, carId, { from: range.from, to: range.to });
  return json({ carId, blocks: (rows ?? []).map(carBlockJson), blocksAvailable: rows !== null });
}

async function createResponse(request: Request, db: PortalD1, carId: number, actor: BlockActor): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseCarBlockInput(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const input = parsed.value;
  if (input.maintenanceItemId !== null) {
    let item: { id: number; car_id: number } | null;
    try {
      item = await db
        .prepare("SELECT id, car_id FROM maintenance_items WHERE id = ?")
        .bind(input.maintenanceItemId)
        .first<{ id: number; car_id: number }>();
    } catch (error) {
      if (isMissingSchema(error)) item = null;
      else throw error;
    }
    if (!item) return validationError({ maintenanceItemId: "That maintenance item does not exist." });
    if (Number(item.car_id) !== carId) return validationError({ maintenanceItemId: "That maintenance item belongs to another car." });
  }
  const createdBy = actor.kind === "admin" ? actor.actorId : await teamActorId(db);
  if (createdBy === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  let id: number;
  let writeLogId: number | null = null;
  try {
  const insert = db
    .prepare(
      "INSERT INTO car_blocks (car_id, start_date, end_date, kind, reason, note, maintenance_item_id, source, agent_name, created_by) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(
      carId,
      input.startDate,
      input.endDate,
      input.kind,
      input.reason,
      input.note,
      input.maintenanceItemId,
      actor.kind === "admin" ? "admin" : "connector",
      actor.kind === "team" ? actor.agent : null,
      createdBy
    );
    if (actor.kind === "team") {
      const after = { carBlock: { ...input, source: "connector", agentName: actor.agent } };
      const [insertId, logId] = await runLogged(
        db,
        insert,
        writeLogStatement(db, { agentName: actor.agent, action: "car.update", carId, entityId: "last_insert", before: null, after })
      );
      id = insertId;
      writeLogId = logId;
    } else {
      const result = await insert.run();
      id = Number((result as { meta?: { last_row_id?: number } }).meta?.last_row_id ?? 0);
    }
  } catch (error) {
    if (isMissingSchema(error)) return migrationPending();
    throw error;
  }
  const row = id ? await getCarBlock(db, carId, id) : null;
  if (!row) return json({ error: "server_error" }, 500);
  return json({ carId, block: carBlockJson(row), writeLogId }, 201);
}

async function deleteResponse(db: PortalD1, carId: number, blockId: number, actor: BlockActor): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  let row: CarBlockRow | null;
  try {
    row = await getCarBlock(db, carId, blockId);
  } catch (error) {
    if (isMissingSchema(error)) return migrationPending();
    throw error;
  }
  if (!row) return json({ error: "not_found", reason: "block_not_found" }, 404);
  const remove = db.prepare("DELETE FROM car_blocks WHERE id = ? AND car_id = ?").bind(blockId, carId);
  let writeLogId: number | null = null;
  if (actor.kind === "team") {
    const [, logId] = await runLogged(
      db,
      remove,
      writeLogStatement(db, {
        agentName: actor.agent,
        action: "car.update",
        carId,
        entityId: blockId,
        before: { carBlock: carBlockJson(row) },
        after: { carBlock: null },
      })
    );
    writeLogId = logId;
  } else {
    await remove.run();
  }
  return json({ carId, deleted: carBlockJson(row), writeLogId });
}

/** /api/portal/admin/cars/:id/blocks[/:blockId]. Admin and CSRF are already enforced by the handler. */
export async function routeAdminCarBlocks(
  request: Request,
  db: PortalD1,
  carId: number,
  blockId: number | null,
  method: string,
  actorId: number
): Promise<Response> {
  const actor: BlockActor = { kind: "admin", actorId };
  if (blockId === null) {
    if (method === "GET") return listResponse(request, db, carId);
    if (method === "POST") return createResponse(request, db, carId, actor);
    return methodNotAllowed("GET, POST");
  }
  if (method === "DELETE") return deleteResponse(db, carId, blockId, actor);
  return methodNotAllowed("DELETE");
}

/** /api/portal/team/cars/:id/blocks[/:blockId]. */
export async function routeTeamCarBlocks(
  request: Request,
  db: PortalD1,
  carId: number,
  blockId: number | null,
  method: string,
  scope: string,
  agent: string
): Promise<Response> {
  const actor: BlockActor = { kind: "team", agent };
  if (blockId === null && method === "GET") {
    if (scope !== "full" && scope !== "read" && scope !== "expense") {
      return json({ error: "forbidden", reason: "car_block_scope", detail: "Listing car blocks needs the full, read or expense team token." }, 403);
    }
    return listResponse(request, db, carId);
  }
  if (blockId !== null && method === "GET") return methodNotAllowed("DELETE");
  const isWrite = (blockId === null && method === "POST") || (blockId !== null && method === "DELETE");
  if (!isWrite) return methodNotAllowed(blockId === null ? "GET, POST" : "DELETE");
  if (scope === "read") return json({ error: "read_only_token" }, 403);
  if (scope !== "full") {
    return json(
      { error: "forbidden", reason: "car_block_scope", detail: "Changing car blocks needs the full team token. Nothing was changed." },
      403
    );
  }
  if (blockId === null) return createResponse(request, db, carId, actor);
  return deleteResponse(db, carId, blockId, actor);
}
