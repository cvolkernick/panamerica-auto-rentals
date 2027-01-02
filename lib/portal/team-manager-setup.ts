/**
 * Team connector manager setup. Full token only.
 *
 *   POST  /api/portal/team/managers
 *         { name, email?, phone? }
 *         Name uses the same rules as admin. Email and phone are optional contact only:
 *         no login, no invite, no email is sent, and no share rate is written.
 *   POST  /api/portal/team/managers/:id/assignments
 *         { car_id, start_date, end_date? }
 *         Same window rules as admin POST /cars/:id/managers (planAssignment), plus the
 *         first-share-rate floor and the retired-car refusal. An optional end_date closes
 *         the new window in the same batch.
 *   PATCH /api/portal/team/managers/:id/assignments/:assignmentId
 *         { end_date }
 *         Ends an open assignment the same way admin unassign does: closeAssignment.
 *   GET   /api/portal/team/managers/:id/assignments
 *         already served by team-manager-assignments.ts.
 *
 * Split writes stay admin-only. Dates before today in Eastern time are refused with 409
 * backdate_not_allowed: backdating is admin-only.
 */
import { carIsRetired, guardConflictCode, MANAGER_ROUTE_REASON, managerChangeStatements, openSegment } from "./car-history";
import { getCarById } from "./db";
import type { D1Prepared, PortalD1 } from "./d1";
import { normalizeLoginEmail } from "./email";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import {
  closeAssignment,
  getManager,
  isRealDate,
  listAssignmentsForCar,
  listRates,
  parseName,
  planAssignment,
  type AssignmentRow,
} from "./managers";
import { parsePhone } from "./phone";
import { teamActorId, writeLogStatement } from "./team-store";

const MANAGERS_REST = "/managers";
const ASSIGNMENTS_REST = /^\/managers\/([1-9]\d*)\/assignments$/;
const ASSIGNMENT_ONE_REST = /^\/managers\/([1-9]\d*)\/assignments\/([1-9]\d*)$/;

const CREATE_KEYS = new Set(["name", "email", "phone"]);
const ASSIGN_KEYS = new Set(["car_id", "start_date", "end_date"]);
const END_KEYS = new Set(["end_date"]);
const SPLIT_KEYS = ["shareBps", "share_bps", "rate", "split", "effectiveFrom", "effective_from", "percent"];

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function fullOnly(): Response {
  return json(
    {
      error: "forbidden",
      reason: "manager_setup_scope",
      detail: "Creating a manager or changing a car assignment needs the full team token. Nothing was saved.",
    },
    403
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function migrationPending(detail: string): Response {
  return json({ error: "conflict", reason: "migration_pending", detail }, 409);
}

function duplicateName(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE/i.test(message) && /managers\.name|name/i.test(message);
}

function openAssignmentConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE/i.test(message) && /car_manager_assignments|car_id/i.test(message);
}

function unknownKeys(body: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(body).filter((key) => !allowed.has(key));
}

async function writeLogReady(db: PortalD1): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_write_log'")
      .bind()
      .first<{ sql: string | null }>();
    return typeof row?.sql === "string" && row.sql.includes("'manager.create'");
  } catch {
    return false;
  }
}

async function contactColumnsReady(db: PortalD1): Promise<boolean> {
  try {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM pragma_table_info('managers') WHERE name IN ('contact_email', 'contact_phone')")
      .bind()
      .first<{ n: number }>();
    return Number(row?.n) === 2;
  } catch {
    return false;
  }
}

function positiveId(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) return Number(raw);
  return null;
}

/** Team tokens may only assign or end manager windows from today (America/New_York) onward. */
export function backdateRefusal(field: string, date: string): Response | null {
  const today = todayEastern();
  if (date >= today) return null;
  const message =
    "Backdating manager assignments is admin-only. " +
    field + " " + date + " is before today (" + today + ", America/New_York). Use today or a later date. Nothing was saved.";
  return json(
    { error: "backdate_not_allowed", reason: "backdate_not_allowed", message, detail: message, fields: { [field]: message } },
    409
  );
}

const ASSIGNMENT_CHANGED = "length(agent_name) BETWEEN 1 AND 80";

function isAssignmentChanged(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("CHECK constraint failed") && message.includes(ASSIGNMENT_CHANGED);
}

/**
 * Capture the car's assignments and car history before planning. The returned statement goes first
 * in the write batch. If anything changed in between, it violates a CHECK (the real agent name is
 * always 1-80 characters) and the whole batch rolls back. Otherwise it writes nothing.
 * Closed assignments are not protected by the unique index on open assignments.
 */
async function assignmentGuard(db: PortalD1, carId: number, assignment?: { managerId: number; startDate: string }) {
  const segment = await openSegment(db, carId);
  const parts = [
    "(SELECT json_group_array(json_array(id, manager_id, start_date, end_date)) FROM " +
      "(SELECT id, manager_id, start_date, end_date FROM car_manager_assignments WHERE car_id = ? ORDER BY id))",
  ];
  if (segment !== "missing_table") {
    parts.push("(SELECT json_group_array(json_array(id, owner_id, manager_id, start_date)) FROM " +
      "(SELECT id, owner_id, manager_id, start_date FROM car_assignment_history WHERE car_id = ? AND end_date IS NULL ORDER BY id))");
  }
  const conditions: string[] = [];
  const binds: unknown[] = [carId];
  for (const part of parts) {
    const row = await db.prepare(`SELECT ${part} AS snapshot`).bind(carId).first<{ snapshot: string }>();
    conditions.push(`${part} IS NOT ?`);
    binds.push(carId, row?.snapshot ?? "[]");
  }
  if (assignment) {
    if (segment !== "missing_table") {
      conditions.push("EXISTS (SELECT 1 FROM cars WHERE id = ? AND status = 'retired')");
      binds.push(carId);
    }
    conditions.push("NOT EXISTS (SELECT 1 FROM manager_share_rates WHERE manager_id = ? AND effective_from <= ?)");
    binds.push(assignment.managerId, assignment.startDate);
  }
  return db
    .prepare(
      `INSERT INTO team_write_log (agent_name, action, car_id, entity_id)
       SELECT '', 'manager_assignment.create', ?, 0
       WHERE ${conditions.join(" OR ")}`
    )
    .bind(...binds);
}

/** Record both ends of a bounded assignment in the permanent car history. */
async function boundedHistoryStatements(
  db: PortalD1, carId: number, managerId: number, startDate: string, endDate: string, actorId: number
): Promise<D1Prepared[]> {
  const segment = await openSegment(db, carId);
  if (!segment || segment === "missing_table" || endDate <= segment.start_date) return [];
  const begin = startDate < segment.start_date ? segment.start_date : startDate;
  const close = (date: string) =>
    db.prepare(
      `UPDATE car_assignment_history
          SET end_date = ?, end_kind = 'manager_transfer', end_reason = ?, closed_by = ?,
              closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ? AND end_date IS NULL`
    ).bind(date, MANAGER_ROUTE_REASON, actorId, segment.id);
  const statements: D1Prepared[] = [];
  const current = segment.manager_id === null ? null : Number(segment.manager_id);
  if (current === managerId) {
    statements.push(close(endDate));
  } else {
    statements.push(close(begin));
    statements.push(
      db.prepare(
        `INSERT INTO car_assignment_history
           (car_id, owner_id, manager_id, start_date, end_date, start_kind, end_kind, reason, end_reason, created_by, closed_by, closed_at)
         VALUES (?, ?, ?, ?, ?, 'manager_transfer', 'manager_transfer', ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
      ).bind(carId, segment.owner_id, managerId, begin, endDate, MANAGER_ROUTE_REASON, MANAGER_ROUTE_REASON, actorId, actorId)
    );
  }
  statements.push(
    db.prepare(
      `INSERT INTO car_assignment_history (car_id, owner_id, manager_id, start_date, start_kind, reason, created_by)
       VALUES (?, ?, NULL, ?, 'manager_transfer', ?, ?)`
    ).bind(carId, segment.owner_id, endDate, MANAGER_ROUTE_REASON, actorId)
  );
  return statements;
}

/** True when [start, end) overlaps another assignment on the same car. end null means open. */
export function assignmentWindowOverlaps(
  history: { id?: number; start_date: string; end_date: string | null }[],
  startDate: string,
  endDate: string | null,
  ignoreId?: number
): boolean {
  const end = endDate ?? "9999-12-31";
  return history.some((row) => {
    if (ignoreId !== undefined && Number(row.id) === ignoreId) return false;
    const rowEnd = row.end_date ?? "9999-12-31";
    return startDate < rowEnd && row.start_date < end;
  });
}

async function latestLogId(db: PortalD1, action: string, entityId: number): Promise<number> {
  const row = await db
    .prepare(`SELECT id FROM team_write_log WHERE action = ? AND entity_id = ? ORDER BY id DESC LIMIT 1`)
    .bind(action, entityId)
    .first<{ id: number }>();
  return row ? Number(row.id) : 0;
}

async function createManager(request: Request, db: PortalD1, agent: string): Promise<Response> {
  if (!(await writeLogReady(db))) {
    return migrationPending("Migration 0058 (manager setup write-log actions) is not applied yet. Nothing was saved.");
  }
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const value = body.value;
  if (!isRecord(value)) return validationError({ body: "Send a JSON object." });
  const split = SPLIT_KEYS.find((key) => key in value);
  if (split) {
    return validationError({ [split]: "Split changes stay admin-only. This route does not set a share." });
  }
  const extra = unknownKeys(value, CREATE_KEYS);
  if (extra.length > 0) return validationError({ body: `Unknown field: ${extra[0]}.` });

  const fields: Record<string, string> = {};
  const name = parseName(value.name, fields);
  let email: string | null = null;
  if (value.email !== undefined && value.email !== null && value.email !== "") {
    email = normalizeLoginEmail(value.email);
    if (!email) fields.email = "Enter a valid email address.";
  }
  let phone: string | null = null;
  if (value.phone !== undefined && value.phone !== null && value.phone !== "") {
    const parsed = parsePhone(value.phone);
    if (!parsed.ok) fields.phone = parsed.error;
    else phone = parsed.value;
  }
  if (Object.keys(fields).length > 0 || name === undefined) return validationError(fields);

  if ((email || phone) && !(await contactColumnsReady(db))) {
    return migrationPending("Migration 0059 (manager contact columns) is not applied yet. Nothing was saved.");
  }

  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);

  const ownersBefore = await db.prepare(`SELECT COUNT(*) AS n FROM owners`).first<{ n: number }>();
  const ratesBefore = await db.prepare(`SELECT COUNT(*) AS n FROM manager_share_rates`).first<{ n: number }>();

  const insert =
    email || phone
      ? db
          .prepare(`INSERT INTO managers (name, created_by, contact_email, contact_phone) VALUES (?, ?, ?, ?)`)
          .bind(name, actorId, email, phone)
      : db.prepare(`INSERT INTO managers (name, created_by) VALUES (?, ?)`).bind(name, actorId);
  const log = writeLogStatement(db, {
    agentName: agent,
    action: "manager.create",
    carId: null,
    entityId: "last_insert",
    before: null,
    // The write log is readable by read and expense tokens; never copy manager contact details into it.
    after: { name, hasContactEmail: email !== null, hasContactPhone: phone !== null, accountId: null, shareBps: null },
  });
  if (typeof db.batch !== "function") throw new Error("d1_batch_required");
  let managerId: number;
  try {
    const results = (await db.batch([insert, log])) as { meta?: { last_row_id?: number } }[];
    managerId = Number(results[0]?.meta?.last_row_id ?? 0);
  } catch (error) {
    if (duplicateName(error)) {
      return json({ error: "conflict", fields: { name: "A manager with this name already exists." } }, 409);
    }
    throw error;
  }

  const row = await db
    .prepare(`SELECT id, name, account_id, created_at FROM managers WHERE id = ?`)
    .bind(managerId)
    .first<{ id: number; name: string; account_id: number | null; created_at: string }>();
  if (!row) return json({ error: "server_error" }, 500);
  const id = Number(row.id);

  const ownersAfter = await db.prepare(`SELECT COUNT(*) AS n FROM owners`).first<{ n: number }>();
  const ratesAfter = await db.prepare(`SELECT COUNT(*) AS n FROM manager_share_rates`).first<{ n: number }>();
  if (Number(ownersAfter?.n) !== Number(ownersBefore?.n) || Number(ratesAfter?.n) !== Number(ratesBefore?.n)) {
    return json({ error: "server_error" }, 500);
  }

  return json(
    {
      manager: {
        id,
        name: row.name,
        email,
        phone,
        has_portal_account: false,
        shareBps: null,
        createdAt: row.created_at,
      },
      writeLogId: await latestLogId(db, "manager.create", id),
    },
    201
  );
}

async function firstRateError(db: PortalD1, managerId: number, startDate: string): Promise<Response | null> {
  const first = (await listRates(db, managerId))[0];
  if (!first || startDate < first.effective_from) {
    return validationError({
      start_date: first
        ? `Use ${first.effective_from} or later, when this manager's first share rate starts.`
        : "This manager has no share rate yet.",
    });
  }
  return null;
}

function assignmentPayload(row: AssignmentRow) {
  return {
    id: Number(row.id),
    car_id: Number(row.car_id),
    manager_id: Number(row.manager_id),
    start_date: row.start_date,
    end_date: row.end_date,
    open: row.end_date === null,
  };
}

async function loadAssignment(db: PortalD1, carId: number, managerId: number, startDate: string): Promise<AssignmentRow | null> {
  const rows = await listAssignmentsForCar(db, carId);
  return rows.find((row) => Number(row.manager_id) === managerId && row.start_date === startDate) ?? null;
}

async function assignCar(request: Request, db: PortalD1, managerId: number, agent: string): Promise<Response> {
  if (!(await writeLogReady(db))) {
    return migrationPending("Migration 0058 (manager setup write-log actions) is not applied yet. Nothing was saved.");
  }
  const manager = await getManager(db, managerId);
  if (!manager) return json({ error: "manager_not_found" }, 404);

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const value = body.value;
  if (!isRecord(value)) return validationError({ body: "Send a JSON object." });
  const split = SPLIT_KEYS.find((key) => key in value);
  if (split) return validationError({ [split]: "Split changes stay admin-only." });
  const extra = unknownKeys(value, ASSIGN_KEYS);
  if (extra.length > 0) return validationError({ body: `Unknown field: ${extra[0]}.` });

  const carId = positiveId(value.car_id);
  if (carId === null) return validationError({ car_id: "Choose a car id." });
  if (!isRealDate(value.start_date)) return validationError({ start_date: "Use a real date as YYYY-MM-DD." });
  const startDate = value.start_date;
  const backdated = backdateRefusal("start_date", startDate);
  if (backdated) return backdated;
  let endDate: string | null = null;
  if (value.end_date !== undefined && value.end_date !== null && value.end_date !== "") {
    if (!isRealDate(value.end_date)) return validationError({ end_date: "Use a real date as YYYY-MM-DD." });
    endDate = value.end_date;
    if (endDate <= startDate) return validationError({ end_date: "Use a date after the start date. The end date is exclusive." });
  }

  if (!(await getCarById(db, carId))) return json({ error: "car_not_found" }, 404);
  const floor = await firstRateError(db, managerId, startDate);
  if (floor) return floor;

  const guard = await assignmentGuard(db, carId, { managerId, startDate });
  const history = await listAssignmentsForCar(db, carId);
  const plan = planAssignment(history, { managerId, startDate });
  if (!plan.ok) {
    const fields: Record<string, string> = {};
    if (plan.fields.managerId) fields.car_id = plan.fields.managerId;
    if (plan.fields.startDate) fields.start_date = plan.fields.startDate;
    return validationError(fields);
  }
  if (plan.open && (await carIsRetired(db, carId))) return json({ error: "conflict", reason: "car_retired" }, 409);

  const projected = history.map((row) =>
    plan.close && Number(row.id) === plan.close.id ? { ...row, end_date: plan.close.endDate } : row
  );
  if (assignmentWindowOverlaps(projected, startDate, endDate)) {
    return validationError({ start_date: "That window overlaps another assignment on this car." });
  }

  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);

  const historyChange =
    endDate === null
      ? await managerChangeStatements(db, carId, managerId, startDate, actorId)
      : await boundedHistoryStatements(db, carId, managerId, startDate, endDate, actorId);

  const beforeOpen = history.find((row) => row.end_date === null) ?? null;
  if (!plan.open) return json({ error: "server_error" }, 500);
  if (typeof db.batch !== "function") throw new Error("d1_batch_required");

  const statements: D1Prepared[] = [guard];
  if (plan.close) {
    statements.push(
      db
        .prepare(`UPDATE car_manager_assignments SET end_date = ? WHERE id = ? AND end_date IS NULL`)
        .bind(plan.close.endDate, plan.close.id)
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, ?, ?)`)
      .bind(carId, managerId, startDate, actorId)
  );
  if (endDate) {
    statements.push(
      db
        .prepare(
          `UPDATE car_manager_assignments SET end_date = ?
            WHERE car_id = ? AND manager_id = ? AND start_date = ? AND end_date IS NULL`
        )
        .bind(endDate, carId, managerId, startDate)
    );
  }
  statements.push(...historyChange);
  statements.push(
    db
      .prepare(
        `INSERT INTO team_write_log (agent_name, action, car_id, entity_id, before_json, after_json)
         SELECT ?, 'manager_assignment.create', ?, id, ?, ?
           FROM car_manager_assignments
          WHERE car_id = ? AND manager_id = ? AND start_date = ?
          ORDER BY id DESC LIMIT 1`
      )
      .bind(
        agent,
        carId,
        beforeOpen
          ? JSON.stringify({
              id: Number(beforeOpen.id),
              manager_id: Number(beforeOpen.manager_id),
              start_date: beforeOpen.start_date,
              end_date: beforeOpen.end_date,
            })
          : null,
        JSON.stringify({ car_id: carId, manager_id: managerId, start_date: startDate, end_date: endDate }),
        carId,
        managerId,
        startDate
      )
  );

  const lateStart = backdateRefusal("start_date", startDate);
  if (lateStart) return lateStart;
  try {
    await db.batch(statements);
  } catch (error) {
    if (isAssignmentChanged(error)) return json({ error: "conflict", reason: "assignment_changed" }, 409);
    if (openAssignmentConflict(error)) return json({ error: "conflict", reason: "car_has_manager" }, 409);
    const code = guardConflictCode(error);
    if (code) return json({ error: "conflict", reason: code }, 409);
    throw error;
  }

  const saved = await loadAssignment(db, carId, managerId, startDate);
  if (!saved) return json({ error: "server_error" }, 500);

  return json(
    {
      assignment: assignmentPayload(saved),
      writeLogId: await latestLogId(db, "manager_assignment.create", Number(saved.id)),
    },
    201
  );
}

async function endAssignment(
  request: Request,
  db: PortalD1,
  managerId: number,
  assignmentId: number,
  agent: string
): Promise<Response> {
  if (!(await writeLogReady(db))) {
    return migrationPending("Migration 0058 (manager setup write-log actions) is not applied yet. Nothing was saved.");
  }
  if (!(await getManager(db, managerId))) return json({ error: "manager_not_found" }, 404);

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const value = body.value;
  if (!isRecord(value)) return validationError({ body: "Send a JSON object." });
  const extra = unknownKeys(value, END_KEYS);
  if (extra.length > 0) return validationError({ body: `Unknown field: ${extra[0]}.` });
  if (!isRealDate(value.end_date)) return validationError({ end_date: "Use a real date as YYYY-MM-DD." });
  const endDate = value.end_date;
  const backdated = backdateRefusal("end_date", endDate);
  if (backdated) return backdated;

  const located = await db
    .prepare(`SELECT car_id FROM car_manager_assignments WHERE id = ? AND manager_id = ?`)
    .bind(assignmentId, managerId)
    .first<{ car_id: number }>();
  if (!located) return json({ error: "assignment_not_found" }, 404);
  const guard = await assignmentGuard(db, Number(located.car_id));

  const row = await db
    .prepare(
      `SELECT a.id, a.car_id, a.manager_id, a.start_date, a.end_date, a.created_at,
              m.name AS manager_name, c.year AS car_year, c.make AS car_make, c.model AS car_model,
              c.license_plate AS car_license_plate
         FROM car_manager_assignments a
         JOIN managers m ON m.id = a.manager_id
         JOIN cars c ON c.id = a.car_id
        WHERE a.id = ?`
    )
    .bind(assignmentId)
    .first<AssignmentRow>();
  if (!row || Number(row.manager_id) !== managerId) return json({ error: "assignment_not_found" }, 404);
  if (typeof db.batch !== "function") throw new Error("d1_batch_required");
  if (row.end_date !== null) return json({ error: "conflict", reason: "already_ended" }, 409);
  if (endDate <= row.start_date) {
    return validationError({ end_date: `Use a date after ${row.start_date}, when this assignment started.` });
  }

  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  const historyChange = await managerChangeStatements(db, Number(row.car_id), null, endDate, actorId);
  const log = writeLogStatement(db, {
    agentName: agent,
    action: "manager_assignment.end",
    carId: Number(row.car_id),
    entityId: assignmentId,
    before: assignmentPayload(row),
    after: { ...assignmentPayload(row), end_date: endDate, open: false },
  });
  const lateEnd = backdateRefusal("end_date", endDate);
  if (lateEnd) return lateEnd;
  try {
    const guarded: PortalD1 = {
      prepare: (query: string) => db.prepare(query),
      batch: (statements: D1Prepared[]) => {
        if (typeof db.batch !== "function") throw new Error("d1_batch_required");
        return db.batch([guard, ...statements]);
      },
    };
    await closeAssignment(guarded, assignmentId, endDate, [...historyChange, log]);
  } catch (error) {
    if (isAssignmentChanged(error)) return json({ error: "conflict", reason: "assignment_changed" }, 409);
    const code = guardConflictCode(error);
    if (code) return json({ error: "conflict", reason: code }, 409);
    throw error;
  }

  const saved = await db
    .prepare(
      `SELECT a.id, a.car_id, a.manager_id, a.start_date, a.end_date, a.created_at
         FROM car_manager_assignments a WHERE a.id = ?`
    )
    .bind(assignmentId)
    .first<AssignmentRow>();
  if (!saved || saved.end_date !== endDate) return json({ error: "conflict", reason: "assignment_changed" }, 409);

  return json({
    assignment: assignmentPayload(saved),
    writeLogId: await latestLogId(db, "manager_assignment.end", assignmentId),
  });
}

export function isTeamManagerSetupWrite(rest: string, method: string): boolean {
  const verb = method.toUpperCase();
  if (rest === MANAGERS_REST && verb === "POST") return true;
  if (ASSIGNMENTS_REST.test(rest) && verb === "POST") return true;
  if (ASSIGNMENT_ONE_REST.test(rest) && verb === "PATCH") return true;
  return false;
}

export async function routeTeamManagerSetup(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  scope: string,
  agent: string
): Promise<Response | null> {
  if (rest === MANAGERS_REST && method === "POST") {
    if (scope !== "full") return fullOnly();
    return createManager(request, db, agent);
  }
  const assign = ASSIGNMENTS_REST.exec(rest);
  if (assign && method === "POST") {
    if (scope !== "full") return fullOnly();
    return assignCar(request, db, Number(assign[1]), agent);
  }
  const one = ASSIGNMENT_ONE_REST.exec(rest);
  if (one && method === "PATCH") {
    if (scope !== "full") return fullOnly();
    return endAssignment(request, db, Number(one[1]), Number(one[2]), agent);
  }
  if (one && method !== "PATCH") return methodNotAllowed("PATCH");
  return null;
}
