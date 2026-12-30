/**
 * Owner Maintenance Approval Workflow — owner queue and approve/decline actions backed by
 * maintenance_approval_rounds (migration 0052).
 *
 * Fixed threshold: $300.00 (30000 cents). Estimates strictly greater than 30000 require owner
 * approval before admin approval. Estimates at or under $300.00 stay internal and are never
 * shown on owner approval routes (direct access returns 404).
 */
import type { D1Prepared, PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { json, readJson, validationError } from "./http";
import {
  isOpenStatus,
  maintenanceCarLabel,
  type MaintenanceCategory,
  type MaintenanceImpact,
  type MaintenancePriority,
  type MaintenanceStatus,
} from "./maintenance";
import {
  APPROVAL_THRESHOLD_CENTS,
  approvalChainMigrationPending,
  approvalChainSchemaReady,
  loadLatestRound,
  parseRevisionDecision,
  type ApprovalRoundRow,
} from "./maintenance-approval-chain";
import { onOwnerMaintenanceApproved } from "./maintenance-approval-hooks";
import { loadMaintenanceFilesForItems } from "./maintenance-files";
import { notifyAdminApprovalRequested, notifyOwnerDeclined } from "./notifications/maintenance";
import type {
  ApprovalRoundStatus,
  MaintenanceApprovalSettingsJson,
  OwnerApprovalStatus,
  OwnerMaintenanceApprovalJson,
  OwnerMaintenanceApprovalListJson,
} from "./types";

export const OWNER_APPROVAL_THRESHOLD_SETTING_KEY = "maintenance_owner_approval_threshold_cents";
export const DEFAULT_OWNER_APPROVAL_THRESHOLD_CENTS = APPROVAL_THRESHOLD_CENTS; // $300.00
export const MAX_OWNER_APPROVAL_THRESHOLD_CENTS = 5000000; // $50,000.00

export const OWNER_APPROVAL_STATUSES: readonly OwnerApprovalStatus[] = [
  "pending_owner",
  "pending_admin",
  "approved",
  "declined",
  "owner_declined",
  "pending_admin_payment",
  "paid_ready",
];

export function isOwnerApprovalStatus(value: string): value is OwnerApprovalStatus {
  return (OWNER_APPROVAL_STATUSES as readonly string[]).includes(value);
}

const ADMIN_SETTINGS_PATH = "/api/portal/admin/settings/maintenance";
const OWNER_APPROVALS_PREFIX = "/api/portal/owner/maintenance-approvals";

async function runBatch(db: PortalD1, statements: D1Prepared[]): Promise<unknown[]> {
  if (typeof db.batch !== "function") {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
  return db.batch(statements);
}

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

type OwnerRoundQueueRow = {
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
  due_date: string | null;
  scheduled_date: string | null;
  version: number;
  assignee_name: string | null;
  open_manager_name: string | null;
  round_id: number;
  revision: number;
  round_estimate_cents: number;
  round_owner_id: number;
  round_status: ApprovalRoundStatus;
  owner_decided_at: string | null;
  admin_decided_at: string | null;
  decline_reason: string | null;
  round_created_at: string;
};

export function isMissingOwnerApprovalSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no such table:s*(portal_settings|owner_maintenance_approvals|owner_maintenance_approval_events|maintenance_approval_rounds)/i.test(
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
        ownerApprovalThresholdCents: APPROVAL_THRESHOLD_CENTS,
        defaultOwnerApprovalThresholdCents: APPROVAL_THRESHOLD_CENTS,
        updatedAt: null,
        updatedBy: null,
      };
    }
    throw error;
  }
  const parsed = row ? parseStoredThreshold(row.value_text) : null;
  return {
    ownerApprovalThresholdCents: parsed ?? APPROVAL_THRESHOLD_CENTS,
    defaultOwnerApprovalThresholdCents: APPROVAL_THRESHOLD_CENTS,
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by != null ? Number(row.updated_by) : null,
  };
}

/** Fixed $300.00 threshold for the approval chain regardless of portal_settings. */
export async function getOwnerApprovalThresholdCents(_db: PortalD1): Promise<number> {
  return APPROVAL_THRESHOLD_CENTS;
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

export function roundRowToOwnerApprovalRow(round: ApprovalRoundRow | null): OwnerApprovalRow | null {
  if (!round || round.status === "superseded") return null;
  const isOwnerDecline = round.status === "declined" && round.owner_decided_at !== null;
  return {
    item_id: Number(round.item_id),
    status: round.status,
    estimate_cents_at_request: Number(round.estimate_cents),
    threshold_cents_at_request: APPROVAL_THRESHOLD_CENTS,
    requested_at: round.created_at,
    owner_approved_at: round.status !== "declined" ? round.owner_decided_at : null,
    owner_approved_by: round.status !== "declined" ? round.owner_decided_by : null,
    owner_declined_at: isOwnerDecline ? round.owner_decided_at : null,
    owner_declined_by: isOwnerDecline ? round.owner_decided_by : null,
    owner_decline_reason: round.decline_reason,
    admin_payment_confirmed_at: round.status === "approved" ? round.admin_decided_at : null,
    admin_payment_confirmed_by: round.status === "approved" ? round.admin_decided_by : null,
    updated_at: round.admin_decided_at ?? round.owner_decided_at ?? round.created_at,
  };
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

/**
 * Single SQL predicate for owner visibility on maintenance approval routes:
 *  - latest round for the item
 *  - r.estimate_cents > 30000
 *  - c.owner_id = viewer
 *  - r.owner_id = viewer
 *  - i.status <> 'canceled'
 */
const OWNER_ROUND_SELECT = [
  "SELECT",
  "  i.id, i.car_id, c.owner_id AS car_owner_id,",
  "  c.year, c.make, c.model, c.license_plate,",
  "  i.title, i.description, i.category, i.priority, i.rental_impact, i.status,",
  "  i.vendor, i.due_date, i.scheduled_date, i.version,",
  "  am.name AS assignee_name, om.name AS open_manager_name,",
  "  r.id AS round_id, r.revision, r.estimate_cents AS round_estimate_cents,",
  "  r.owner_id AS round_owner_id, r.status AS round_status,",
  "  r.owner_decided_at, r.admin_decided_at, r.decline_reason, r.created_at AS round_created_at",
  "FROM maintenance_approval_rounds r",
  "JOIN (",
  "  SELECT item_id, MAX(revision) AS max_rev",
  "  FROM maintenance_approval_rounds",
  "  GROUP BY item_id",
  ") latest ON latest.item_id = r.item_id AND latest.max_rev = r.revision",
  "JOIN maintenance_items i ON i.id = r.item_id",
  "JOIN cars c ON c.id = i.car_id",
  "LEFT JOIN managers am ON am.id = i.assigned_manager_id",
  "LEFT JOIN (",
  "  SELECT a2.car_id, m.name",
  "  FROM car_manager_assignments a2",
  "  JOIN managers m ON m.id = a2.manager_id",
  "  WHERE a2.end_date IS NULL",
  ") om ON om.car_id = i.car_id",
  "WHERE c.owner_id = ? AND r.owner_id = ? AND r.estimate_cents > ? AND i.status <> 'canceled'",
].join("\n");

function toOwnerApprovalJson(row: OwnerRoundQueueRow): OwnerMaintenanceApprovalJson {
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
    estimateCents: Number(row.round_estimate_cents),
    dueDate: row.due_date,
    scheduledDate: row.scheduled_date,
    managerName: row.assignee_name ?? row.open_manager_name ?? null,
    approvalStatus: row.round_status as OwnerApprovalStatus,
    requestedAt: row.round_created_at,
    approvedAt: row.round_status !== "declined" ? row.owner_decided_at : null,
    declinedAt: row.round_status === "declined" ? (row.owner_decided_at ?? row.admin_decided_at) : null,
    declineReason: row.decline_reason,
    paymentConfirmedAt: row.round_status === "approved" ? row.admin_decided_at : null,
    revision: Number(row.revision),
    version: Number(row.version),
  };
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
    if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();

    const result = await db
      .prepare(OWNER_ROUND_SELECT + " ORDER BY r.created_at DESC, i.id DESC")
      .bind(ownerId, ownerId, APPROVAL_THRESHOLD_CENTS)
      .all<OwnerRoundQueueRow>();

    const filesByItem = await loadMaintenanceFilesForItems(
      db,
      result.results.map((row) => Number(row.id))
    );

    const pending: OwnerMaintenanceApprovalJson[] = [];
    const history: OwnerMaintenanceApprovalJson[] = [];

    for (const row of result.results) {
      const files = filesByItem.get(Number(row.id)) ?? [];
      const item = { ...toOwnerApprovalJson(row), files };
      if (row.round_status === "pending_owner" && isOpenStatus(row.status)) {
        pending.push(item);
      } else if (row.round_status !== "superseded") {
        history.push(item);
      }
    }

    const payload: OwnerMaintenanceApprovalListJson = {
      thresholdCents: APPROVAL_THRESHOLD_CENTS,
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
  if (!(await approvalChainSchemaReady(db))) return approvalChainMigrationPending();

  const itemId = Number(actionMatch[1]);
  const action = actionMatch[2] as "approve" | "decline";

  // Server-side visibility check FIRST: hidden items return 404 with no detail that reveals them.
  const row = await db
    .prepare(OWNER_ROUND_SELECT + " AND i.id = ?")
    .bind(ownerId, ownerId, APPROVAL_THRESHOLD_CENTS, itemId)
    .first<OwnerRoundQueueRow>();
  if (!row) return json({ error: "not_found" }, 404);

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseRevisionDecision(body.value, action === "decline");
  if (!parsed.ok) return validationError(parsed.fields);

  if (!isOpenStatus(row.status)) {
    return json({ error: "conflict", reason: "item_not_open" }, 409);
  }
  if (Number(row.revision) !== parsed.revision) {
    return json({ error: "conflict", reason: "stale_revision" }, 409);
  }
  if (row.round_status !== "pending_owner") {
    const reason =
      row.round_status === "pending_admin" || row.round_status === "approved"
        ? "already_approved"
        : row.round_status === "declined"
          ? "already_declined"
          : "not_pending_approval";
    return json({ error: "conflict", reason }, 409);
  }

  const estimateCents = Number(row.round_estimate_cents);
  const now = new Date().toISOString();

  if (action === "approve") {
    const results = await runBatch(db, [
      db
        .prepare(
          "UPDATE maintenance_approval_rounds SET status = 'pending_admin', owner_decided_by = ?, owner_decided_at = ? WHERE id = ? AND revision = ? AND status = 'pending_owner'"
        )
        .bind(ownerId, now, Number(row.round_id), parsed.revision),
    ]);
    const changes = Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
    if (changes !== 1) return json({ error: "conflict", reason: "already_decided" }, 409);

    await onOwnerMaintenanceApproved({
      itemId,
      carId: Number(row.car_id),
      ownerId,
      title: row.title,
      vendor: row.vendor,
      estimateCents,
      thresholdCents: APPROVAL_THRESHOLD_CENTS,
      approvedAt: now,
    });

    await notifyAdminApprovalRequested(db, env, itemId, {
      ownerApproved: true,
      revision: parsed.revision,
    });

    const updated = await db
      .prepare(OWNER_ROUND_SELECT + " AND i.id = ?")
      .bind(ownerId, ownerId, APPROVAL_THRESHOLD_CENTS, itemId)
      .first<OwnerRoundQueueRow>();
    if (!updated) return json({ error: "server_error" }, 500);
    const files = await loadMaintenanceFilesForItems(db, [itemId]);
    return json({ item: { ...toOwnerApprovalJson(updated), files: files.get(itemId) ?? [] } });
  }

  const results = await runBatch(db, [
    db
      .prepare(
        "UPDATE maintenance_approval_rounds SET status = 'declined', owner_decided_by = ?, owner_decided_at = ?, decline_reason = ? WHERE id = ? AND revision = ? AND status = 'pending_owner'"
      )
      .bind(ownerId, now, parsed.reason, Number(row.round_id), parsed.revision),
  ]);
  const changes = Number((results[0] as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
  if (changes !== 1) return json({ error: "conflict", reason: "already_decided" }, 409);

  await notifyOwnerDeclined(db, env, itemId, parsed.reason!);

  const updated = await db
    .prepare(OWNER_ROUND_SELECT + " AND i.id = ?")
    .bind(ownerId, ownerId, APPROVAL_THRESHOLD_CENTS, itemId)
    .first<OwnerRoundQueueRow>();
  if (!updated) return json({ error: "server_error" }, 500);
  const files = await loadMaintenanceFilesForItems(db, [itemId]);
  return json({ item: { ...toOwnerApprovalJson(updated), files: files.get(itemId) ?? [] } });
}

export { loadLatestRound };
