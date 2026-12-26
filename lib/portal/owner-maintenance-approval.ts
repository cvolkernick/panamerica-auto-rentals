/**
 * Owner Maintenance Approval Workflow (V1) — settings, approval state sync, owner queue/actions,
 * and admin manual payment confirmation.
 *
 * Threshold default: $300.00 (30000 cents), matching the Panamerica management agreement repair
 * threshold. Estimates strictly greater than (>) the configured threshold require owner approval.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { loadMaintenanceFilesForItems } from "./maintenance-files";

async function runBatch(db: PortalD1, statements: D1Prepared[]): Promise<unknown[]> {
  if (typeof db.batch !== "function") {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
  return db.batch(statements);
}
import { json, readJson, validationError } from "./http";
import {
  buildMaintenanceEvent,
  isOpenStatus,
  maintenanceCarLabel,
  type MaintenanceActorType,
  type MaintenanceCategory,
  type MaintenanceImpact,
  type MaintenancePriority,
  type MaintenanceStatus,
} from "./maintenance";
import { onOwnerMaintenanceApproved } from "./maintenance-approval-hooks";
import type { PortalEnv } from "./env";
import { notifyOwnerDeclined } from "./notifications/maintenance";
import type {
  MaintenanceApprovalSettingsJson,
  OwnerApprovalStatus,
  OwnerMaintenanceApprovalJson,
  OwnerMaintenanceApprovalListJson,
} from "./types";

export const OWNER_APPROVAL_THRESHOLD_SETTING_KEY = "maintenance_owner_approval_threshold_cents";
export const DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS = 30000; // $300.00
export const MAX_OWNER_APPROVAL_THRESHOLD_CENTS = 5000000; // $50,000.00

export const OWNER_APPROVAL_STATUSES: readonly OwnerApprovalStatus[] = [
  "pending_owner",
  "owner_declined",
  "pending_admin_payment",
  "paid_ready",
];

export function isOwnerApprovalStatus(value: string): value is OwnerApprovalStatus {
  return (OWNER_APPROVAL_STATUSES as readonly string[]).includes(value);
}

const ADMIN_SETTINGS_PATH = "/api/portal/admin/settings/maintenance";
const OWNER_APPROVALS_PREFIX = "/api/portal/owner/maintenance-approvals";

export type OwnerApprovalRow = {
  item_id: number;
  status: OwnerApprovalStatus;
  estimate_cents_at_request: number;
  threshold_cents_at_request: number;
  requested_at: string;
  owner_approved_at: string | null;
  owner_approved_by: number | null;
  owner_declined_at: string | null;
  owner_declined_by: number | null;
  owner_decline_reason: string | null;
  admin_payment_confirmed_at: string | null;
  admin_payment_confirmed_by: number | null;
  updated_at: string;
};

type SettingRow = {
  key: string;
  value_text: string;
  updated_at: string;
  updated_by: number | null;
};

type OwnerQueueRow = {
  id: number;
  car_id: number;
  car_owner_id: number;
  year: number;
  make: string;
  model: string;
  license_plate: string;
  title: string;
  description: string | null;
  category: MaintenanceCategory;
  priority: MaintenancePriority;
  rental_impact: MaintenanceImpact;
  status: MaintenanceStatus;
  vendor: string | null;
  estimate_cents: number | null;
  due_date: string | null;
  scheduled_date: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  assignee_name: string | null;
  open_manager_name: string | null;
  approval_status: OwnerApprovalStatus | null;
  approval_requested_at: string | null;
  owner_approved_at: string | null;
  owner_declined_at: string | null;
  owner_decline_reason: string | null;
  admin_payment_confirmed_at: string | null;
};

export function isMissingOwnerApprovalSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no such table:\s*(portal_settings|owner_maintenance_approvals|owner_maintenance_approval_events)/i.test(
    message
  );
}

export function ownerApprovalMigrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

export async function ownerApprovalSchemaReady(db: PortalD1): Promise<boolean> {
  const result = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('portal_settings', 'owner_maintenance_approvals', 'owner_maintenance_approval_events')"
    )
    .first<{ n: number }>();
  return Number(result?.n ?? 0) === 3;
}

export async function getMaintenanceApprovalSettings(
  db: PortalD1
): Promise<MaintenanceApprovalSettingsJson> {
  let row: SettingRow | null = null;
  try {
    row = await db
      .prepare("SELECT key, value_text, updated_at, updated_by FROM portal_settings WHERE key = ?")
      .bind(OWNER_APPROVAL_THRESHOLD_SETTING_KEY)
      .first<SettingRow>();
  } catch (error) {
    if (isMissingOwnerApprovalSchema(error)) {
      return {
        ownerApprovalThresholdCents: DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS,
        defaultOwnerApprovalThresholdCents: DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS,
        updatedAt: null,
        updatedBy: null,
      };
    }
    throw error;
  }
  const parsed = row ? parseStoredThreshold(row.value_text) : null;
  return {
    ownerApprovalThresholdCents: parsed ?? DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS,
    defaultOwnerApprovalThresholdCents: DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS,
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by != null ? Number(row.updated_by) : null,
  };
}

export async function getOwnerApprovalThresholdCents(db: PortalD1): Promise<number> {
  const settings = await getMaintenanceApprovalSettings(db);
  return settings.ownerApprovalThresholdCents;
}

function parseStoredThreshold(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_OWNER_APPROVAL_THRESHOLD_CENTS) return null;
  return value;
}

export function parseThresholdPatch(
  value: unknown
): { ok: true; thresholdCents: number } | { ok: false; fields: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, fields: { ownerApprovalThresholdCents: "Send a JSON object with ownerApprovalThresholdCents." } };
  }
  const raw = (value as Record<string, unknown>).ownerApprovalThresholdCents;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_OWNER_APPROVAL_THRESHOLD_CENTS) {
    return {
      ok: false,
      fields: {
        ownerApprovalThresholdCents: "Enter a whole cent amount between $0.00 and $50,000.00.",
      },
    };
  }
  return { ok: true, thresholdCents: raw };
}

export function parseDeclineReason(
  value: unknown
): { ok: true; reason: string } | { ok: false; fields: Record<string, string> } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, fields: { reason: "Enter a reason for declining this maintenance estimate." } };
  }
  const raw = (value as Record<string, unknown>).reason;
  if (typeof raw !== "string") {
    return { ok: false, fields: { reason: "Enter a reason for declining this maintenance estimate." } };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, fields: { reason: "A decline reason is required." } };
  }
  if (trimmed.length > 500) {
    return { ok: false, fields: { reason: "Keep the decline reason at 500 characters or fewer." } };
  }
  return { ok: true, reason: trimmed };
}

export async function loadApprovalMap(
  db: PortalD1,
  itemIds: number[]
): Promise<Map<number, OwnerApprovalRow>> {
  const map = new Map<number, OwnerApprovalRow>();
  if (itemIds.length === 0) return map;
  try {
    const placeholders = itemIds.map(() => "?").join(", ");
    const result = await db
      .prepare(
        "SELECT item_id, status, estimate_cents_at_request, threshold_cents_at_request, requested_at, owner_approved_at, owner_approved_by, owner_declined_at, owner_declined_by, owner_decline_reason, admin_payment_confirmed_at, admin_payment_confirmed_by, updated_at FROM owner_maintenance_approvals WHERE item_id IN (" + placeholders + ")"
      )
      .bind(...itemIds)
      .all<OwnerApprovalRow>();
    for (const row of result.results) {
      map.set(Number(row.item_id), row);
    }
  } catch (error) {
    if (isMissingOwnerApprovalSchema(error)) return map;
    throw error;
  }
  return map;
}

export async function loadSingleApproval(
  db: PortalD1,
  itemId: number
): Promise<OwnerApprovalRow | null> {
  try {
    return await db
      .prepare(
        "SELECT item_id, status, estimate_cents_at_request, threshold_cents_at_request, requested_at, owner_approved_at, owner_approved_by, owner_declined_at, owner_declined_by, owner_decline_reason, admin_payment_confirmed_at, admin_payment_confirmed_by, updated_at FROM owner_maintenance_approvals WHERE item_id = ?"
      )
      .bind(itemId)
      .first<OwnerApprovalRow>();
  } catch (error) {
    if (isMissingOwnerApprovalSchema(error)) return null;
    throw error;
  }
}

export type OwnerApprovalSyncResult = {
  /** True only when this sync moved the item INTO pending_owner (new request or re-request after a decline). */
  enteredPendingOwner: boolean;
  thresholdCents: number | null;
};

const SYNC_NONE: OwnerApprovalSyncResult = { enteredPendingOwner: false, thresholdCents: null };

export async function syncOwnerApprovalForItem(
  db: PortalD1,
  input: {
    itemId: number;
    carId: number;
    status: MaintenanceStatus;
    estimateCents: number | null;
    previousEstimateCents: number | null;
    actorType: MaintenanceActorType;
    actorUserId: number;
    now: string;
  }
): Promise<OwnerApprovalSyncResult> {
  let existing: OwnerApprovalRow | null;
  let thresholdCents: number;
  try {
    if (!(await ownerApprovalSchemaReady(db))) return SYNC_NONE;
    thresholdCents = await getOwnerApprovalThresholdCents(db);
    existing = await loadSingleApproval(db, input.itemId);
  } catch (error) {
    if (isMissingOwnerApprovalSchema(error)) return SYNC_NONE;
    throw error;
  }

  if (existing && (existing.status === "pending_admin_payment" || existing.status === "paid_ready")) {
    return SYNC_NONE;
  }

  if (!isOpenStatus(input.status)) {
    return SYNC_NONE;
  }

  const exceeds = input.estimateCents !== null && input.estimateCents > thresholdCents;
  let enteredPendingOwner = false;

  if (exceeds && input.estimateCents !== null) {
    if (!existing) {
      await runBatch(db, [
        db
          .prepare(
            "INSERT INTO owner_maintenance_approvals (item_id, status, estimate_cents_at_request, threshold_cents_at_request, requested_at, updated_at) VALUES (?, 'pending_owner', ?, ?, ?, ?)"
          )
          .bind(input.itemId, input.estimateCents, thresholdCents, input.now, input.now),
        db
          .prepare(
            "INSERT INTO owner_maintenance_approval_events (item_id, car_id, action, actor_type, actor_user_id, estimate_cents, threshold_cents, reason, at) VALUES (?, ?, 'requested', ?, ?, ?, ?, NULL, ?)"
          )
          .bind(
            input.itemId,
            input.carId,
            input.actorType,
            input.actorUserId,
            input.estimateCents,
            thresholdCents,
            input.now
          ),
      ]);
      enteredPendingOwner = true;
    }

    if (existing && existing.status === "pending_owner") {
      if (
        Number(existing.estimate_cents_at_request) !== input.estimateCents ||
        Number(existing.threshold_cents_at_request) !== thresholdCents
      ) {
        await db
          .prepare(
            "UPDATE owner_maintenance_approvals SET estimate_cents_at_request = ?, threshold_cents_at_request = ?, updated_at = ? WHERE item_id = ? AND status = 'pending_owner'"
          )
          .bind(input.estimateCents, thresholdCents, input.now, input.itemId)
          .run();
      }
      return SYNC_NONE;
    }

    if (existing && existing.status === "owner_declined" && input.estimateCents !== input.previousEstimateCents) {
      await runBatch(db, [
        db
          .prepare(
            "UPDATE owner_maintenance_approvals SET status = 'pending_owner', estimate_cents_at_request = ?, threshold_cents_at_request = ?, requested_at = ?, owner_declined_at = NULL, owner_declined_by = NULL, owner_decline_reason = NULL, updated_at = ? WHERE item_id = ? AND status = 'owner_declined'"
          )
          .bind(input.estimateCents, thresholdCents, input.now, input.now, input.itemId),
        db
          .prepare(
            "INSERT INTO owner_maintenance_approval_events (item_id, car_id, action, actor_type, actor_user_id, estimate_cents, threshold_cents, reason, at) VALUES (?, ?, 'requested', ?, ?, ?, ?, NULL, ?)"
          )
          .bind(
            input.itemId,
            input.carId,
            input.actorType,
            input.actorUserId,
            input.estimateCents,
            thresholdCents,
            input.now
          ),
      ]);
      enteredPendingOwner = true;
    }
  }

  if (existing && existing.status === "pending_owner") {
    await db
      .prepare("DELETE FROM owner_maintenance_approvals WHERE item_id = ? AND status = 'pending_owner'")
      .bind(input.itemId)
      .run();
  }
  return { enteredPendingOwner, thresholdCents };
}

export async function routeAdminMaintenanceSettings(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  if (path !== ADMIN_SETTINGS_PATH) return null;
  if (!(await ownerApprovalSchemaReady(db))) return ownerApprovalMigrationPending();

  if (method === "GET" || method === "HEAD") {
    const settings = await getMaintenanceApprovalSettings(db);
    return json(settings);
  }
  if (method === "PATCH") {
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseThresholdPatch(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    const now = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO portal_settings (key, value_text, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_text = excluded.value_text, updated_at = excluded.updated_at, updated_by = excluded.updated_by"
      )
      .bind(OWNER_APPROVAL_THRESHOLD_SETTING_KEY, String(parsed.thresholdCents), now, actorId)
      .run();
    const settings = await getMaintenanceApprovalSettings(db);
    return json(settings);
  }
  return json({ error: "method_not_allowed" }, 405, { allow: "GET, PATCH" });
}

const OWNER_QUEUE_SELECT = [
  "SELECT",
  "  i.id, i.car_id, c.owner_id AS car_owner_id,",
  "  c.year, c.make, c.model, c.license_plate,",
  "  i.title, i.description, i.category, i.priority, i.rental_impact, i.status,",
  "  i.vendor, i.estimate_cents, i.due_date, i.scheduled_date,",
  "  i.version, i.created_at, i.updated_at,",
  "  am.name AS assignee_name, om.name AS open_manager_name,",
  "  a.status AS approval_status,",
  "  a.requested_at AS approval_requested_at,",
  "  a.owner_approved_at,",
  "  a.owner_declined_at,",
  "  a.owner_decline_reason,",
  "  a.admin_payment_confirmed_at",
  "FROM maintenance_items i",
  "JOIN cars c ON c.id = i.car_id",
  "LEFT JOIN owner_maintenance_approvals a ON a.item_id = i.id",
  "LEFT JOIN managers am ON am.id = i.assigned_manager_id",
  "LEFT JOIN (",
  "  SELECT a2.car_id, m.name",
  "  FROM car_manager_assignments a2",
  "  JOIN managers m ON m.id = a2.manager_id",
  "  WHERE a2.end_date IS NULL",
  ") om ON om.car_id = i.car_id",
].join("\n");

function toOwnerApprovalJson(row: OwnerQueueRow, effectiveStatus: OwnerApprovalStatus): OwnerMaintenanceApprovalJson {
  return {
    id: Number(row.id),
    carId: Number(row.car_id),
    carLabel: maintenanceCarLabel({
      year: Number(row.year),
      make: row.make,
      model: row.model,
      licensePlate: row.license_plate,
    }),
    title: row.title,
    description: row.description,
    category: row.category,
    priority: row.priority,
    rentalImpact: row.rental_impact,
    maintenanceStatus: row.status,
    vendor: row.vendor,
    estimateCents: row.estimate_cents === null ? null : Number(row.estimate_cents),
    dueDate: row.due_date,
    scheduledDate: row.scheduled_date,
    managerName: row.assignee_name ?? row.open_manager_name ?? null,
    approvalStatus: effectiveStatus,
    requestedAt: row.approval_requested_at ?? row.updated_at,
    approvedAt: row.owner_approved_at,
    declinedAt: row.owner_declined_at,
    declineReason: row.owner_decline_reason,
    paymentConfirmedAt: row.admin_payment_confirmed_at,
    version: Number(row.version),
  };
}

function isRowPendingOwner(row: OwnerQueueRow, thresholdCents: number): boolean {
  if (!isOpenStatus(row.status)) return false;
  if (row.approval_status === "pending_owner") return true;
  if (row.approval_status === null && row.estimate_cents !== null && Number(row.estimate_cents) > thresholdCents) {
    return true;
  }
  return false;
}

export async function routeOwnerMaintenanceApprovals(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  ownerId: number,
  env: PortalEnv | null = null
): Promise<Response | null> {
  if (path === OWNER_APPROVALS_PREFIX) {
    if (method !== "GET" && method !== "HEAD") {
      return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (!(await ownerApprovalSchemaReady(db))) return ownerApprovalMigrationPending();
    const thresholdCents = await getOwnerApprovalThresholdCents(db);
    const result = await db
      .prepare(
        OWNER_QUEUE_SELECT + " WHERE c.owner_id = ? AND (a.status IS NOT NULL OR (i.estimate_cents IS NOT NULL AND i.estimate_cents > ? AND i.status NOT IN ('completed', 'canceled'))) ORDER BY i.id DESC"
      )
      .bind(ownerId, thresholdCents)
      .all<OwnerQueueRow>();

    const pending: OwnerMaintenanceApprovalJson[] = [];
    const history: OwnerMaintenanceApprovalJson[] = [];
    const filesByItem = await loadMaintenanceFilesForItems(
      db,
      result.results.map((row) => Number(row.id))
    );
    for (const row of result.results) {
      const files = filesByItem.get(Number(row.id)) ?? [];
      if (isRowPendingOwner(row, thresholdCents)) {
        pending.push({ ...toOwnerApprovalJson(row, "pending_owner"), files });
      } else if (row.approval_status && row.approval_status !== "pending_owner") {
        history.push({ ...toOwnerApprovalJson(row, row.approval_status), files });
      }
    }
    const payload: OwnerMaintenanceApprovalListJson = {
      thresholdCents,
      pending,
      history,
    };
    return json(payload);
  }

  const actionMatch = path.match(
    /^\/api\/portal\/owner\/maintenance-approvals\/([1-9]\d*)\/(approve|decline)$/
  );
  if (!actionMatch) return null;
  if (method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }
  if (!(await ownerApprovalSchemaReady(db))) return ownerApprovalMigrationPending();

  const itemId = Number(actionMatch[1]);
  const action = actionMatch[2] as "approve" | "decline";
  const thresholdCents = await getOwnerApprovalThresholdCents(db);

  const row = await db
    .prepare(OWNER_QUEUE_SELECT + " WHERE i.id = ? AND c.owner_id = ?")
    .bind(itemId, ownerId)
    .first<OwnerQueueRow>();
  if (!row) return json({ error: "not_found" }, 404);

  if (!isRowPendingOwner(row, thresholdCents)) {
    const reason =
      row.approval_status === "pending_admin_payment" || row.approval_status === "paid_ready"
        ? "already_approved"
        : row.approval_status === "owner_declined"
          ? "already_declined"
          : "not_pending_approval";
    return json({ error: "conflict", reason }, 409);
  }

  const estimateCents = Number(row.estimate_cents ?? 0);
  const now = new Date().toISOString();

  if (action === "approve") {
    await runBatch(db, [
      db
        .prepare(
          "INSERT INTO owner_maintenance_approvals (item_id, status, estimate_cents_at_request, threshold_cents_at_request, requested_at, owner_approved_at, owner_approved_by, owner_declined_at, owner_declined_by, owner_decline_reason, updated_at) VALUES (?, 'pending_admin_payment', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?) ON CONFLICT(item_id) DO UPDATE SET status = 'pending_admin_payment', estimate_cents_at_request = excluded.estimate_cents_at_request, threshold_cents_at_request = excluded.threshold_cents_at_request, owner_approved_at = excluded.owner_approved_at, owner_approved_by = excluded.owner_approved_by, owner_declined_at = NULL, owner_declined_by = NULL, owner_decline_reason = NULL, updated_at = excluded.updated_at"
        )
        .bind(
          itemId,
          estimateCents,
          thresholdCents,
          row.approval_requested_at ?? now,
          now,
          ownerId,
          now
        ),
      db
        .prepare(
          "INSERT INTO owner_maintenance_approval_events (item_id, car_id, action, actor_type, actor_user_id, estimate_cents, threshold_cents, reason, at) VALUES (?, ?, 'owner_approved', 'owner', ?, ?, ?, NULL, ?)"
        )
        .bind(itemId, Number(row.car_id), ownerId, estimateCents, thresholdCents, now),
    ]);

    await onOwnerMaintenanceApproved({
      itemId,
      carId: Number(row.car_id),
      ownerId,
      title: row.title,
      vendor: row.vendor,
      estimateCents,
      thresholdCents,
      approvedAt: now,
    });

    const updated = await db
      .prepare(OWNER_QUEUE_SELECT + " WHERE i.id = ? AND c.owner_id = ?")
      .bind(itemId, ownerId)
      .first<OwnerQueueRow>();
    if (!updated) return json({ error: "server_error" }, 500);
    return json({ item: await withOwnerApprovalFiles(db, toOwnerApprovalJson(updated, "pending_admin_payment")) });
  }

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseDeclineReason(body.value);
  if (!parsed.ok) return validationError(parsed.fields);

  await runBatch(db, [
    db
      .prepare(
        "INSERT INTO owner_maintenance_approvals (item_id, status, estimate_cents_at_request, threshold_cents_at_request, requested_at, owner_declined_at, owner_declined_by, owner_decline_reason, updated_at) VALUES (?, 'owner_declined', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET status = 'owner_declined', estimate_cents_at_request = excluded.estimate_cents_at_request, threshold_cents_at_request = excluded.threshold_cents_at_request, owner_declined_at = excluded.owner_declined_at, owner_declined_by = excluded.owner_declined_by, owner_decline_reason = excluded.owner_decline_reason, updated_at = excluded.updated_at"
      )
      .bind(
        itemId,
        estimateCents,
        thresholdCents,
        row.approval_requested_at ?? now,
        now,
        ownerId,
        parsed.reason,
        now
      ),
    db
      .prepare(
        "INSERT INTO owner_maintenance_approval_events (item_id, car_id, action, actor_type, actor_user_id, estimate_cents, threshold_cents, reason, at) VALUES (?, ?, 'owner_declined', 'owner', ?, ?, ?, ?, ?)"
      )
      .bind(itemId, Number(row.car_id), ownerId, estimateCents, thresholdCents, parsed.reason, now),
  ]);

  await notifyOwnerDeclined(db, env, itemId, parsed.reason);

  const updated = await db
    .prepare(OWNER_QUEUE_SELECT + " WHERE i.id = ? AND c.owner_id = ?")
    .bind(itemId, ownerId)
    .first<OwnerQueueRow>();
  if (!updated) return json({ error: "server_error" }, 500);
  return json({ item: await withOwnerApprovalFiles(db, toOwnerApprovalJson(updated, "owner_declined")) });
}

export async function confirmOwnerMaintenancePayment(
  db: PortalD1,
  itemId: number,
  carId: number,
  currentVersion: number,
  adminUserId: number
): Promise<{ ok: true } | { ok: false; response: Response }> {
  if (!(await ownerApprovalSchemaReady(db))) {
    return { ok: false, response: ownerApprovalMigrationPending() };
  }
  const approval = await loadSingleApproval(db, itemId);
  if (!approval || approval.status !== "pending_admin_payment") {
    return {
      ok: false,
      response: json({ error: "conflict", reason: "not_pending_payment" }, 409),
    };
  }

  const nowDate = new Date();
  const now = nowDate.toISOString();
  const built = buildMaintenanceEvent({
    itemId,
    carId,
    action: "update",
    actor: { type: "admin", userId: adminUserId },
    currentVersion,
    changes: {
      ownerApprovalStatus: ["pending_admin_payment", "paid_ready"],
      ownerPaymentConfirmedAt: [null, now],
    },
    now: nowDate,
  });
  if (!built.ok) {
    return { ok: false, response: json({ error: "conflict", reason: built.reason }, 409) };
  }

  const nextVersion = built.event.stamp.version;
  const results = await runBatch(db, [
    db
      .prepare(
        "UPDATE owner_maintenance_approvals SET status = 'paid_ready', admin_payment_confirmed_at = ?, admin_payment_confirmed_by = ?, updated_at = ? WHERE item_id = ? AND status = 'pending_admin_payment'"
      )
      .bind(now, adminUserId, now, itemId),
    db
      .prepare(
        "INSERT INTO owner_maintenance_approval_events (item_id, car_id, action, actor_type, actor_user_id, estimate_cents, threshold_cents, reason, at) SELECT ?, ?, 'admin_payment_confirmed', 'admin', ?, ?, ?, NULL, ? WHERE changes() = 1"
      )
      .bind(
        itemId,
        carId,
        adminUserId,
        Number(approval.estimate_cents_at_request),
        Number(approval.threshold_cents_at_request),
        now
      ),
    db
      .prepare(
        "UPDATE maintenance_items SET version = ?, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?"
      )
      .bind(nextVersion, built.event.stamp.at, adminUserId, itemId, currentVersion),
    db
      .prepare(
        "INSERT INTO maintenance_item_events (item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope, action, from_status, to_status, changes, note_text, link_id) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM maintenance_items WHERE id = ? AND version = ?)"
      )
      .bind(
        built.event.itemId,
        built.event.carId,
        built.event.at,
        built.event.actorType,
        built.event.actorUserId,
        built.event.actorManagerId,
        built.event.agentName,
        built.event.tokenScope,
        built.event.action,
        built.event.fromStatus,
        built.event.toStatus,
        built.event.changesJson,
        built.event.noteText,
        built.event.linkId,
        itemId,
        nextVersion
      ),
  ]);

  const approvalChanges = Number(
    (results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0
  );
  if (approvalChanges !== 1) {
    return {
      ok: false,
      response: json({ error: "conflict", reason: "not_pending_payment" }, 409),
    };
  }
  return { ok: true };
}

async function withOwnerApprovalFiles(
  db: PortalD1,
  item: OwnerMaintenanceApprovalJson
): Promise<OwnerMaintenanceApprovalJson> {
  const files = await loadMaintenanceFilesForItems(db, [item.id]);
  return { ...item, files: files.get(item.id) ?? [] };
}
