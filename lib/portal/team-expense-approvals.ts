/**
 * Read-only team view of the admin expense-approvals queue.
 *
 * GET /api/portal/team/expense-approvals?status=pending
 * Full, read, and expense team tokens. No approve, decline, or other writes.
 * Owner names and emails are omitted; each row carries ownerId only.
 */
import type { PortalD1 } from "./d1";
import { json, validationError } from "./http";
import { maintenanceCarLabel } from "./maintenance";
import { managerExpenseSchemaReady } from "./manager-expense-requests";
import { isMissingSchema } from "./receipts";

export const TEAM_EXPENSE_APPROVALS_REST = "/expense-approvals";

export type TeamExpenseApprovalJson = {
  kind: "manager_request" | "agent_batch_line";
  id: number;
  position: number | null;
  itemId: number | null;
  carId: number;
  car: string;
  ownerId: number;
  amountCents: number;
  stage: string;
  submittedAt: string;
};

function nowIso(now: Date): string {
  return now.toISOString();
}

export async function listTeamExpenseApprovals(
  request: Request,
  db: PortalD1,
  now = new Date()
): Promise<Response> {
  const status = new URL(request.url).searchParams.get("status") ?? "pending";
  if (status !== "pending") return validationError({ status: "The queue shows pending approvals." });

  const approvals: TeamExpenseApprovalJson[] = [];
  try {
    if (await managerExpenseSchemaReady(db)) {
      const managerRows = (
        await db
          .prepare(
            `SELECT r.id, r.created_at, e.car_id, e.amount_cents, e.maintenance_item_id,
                    c.owner_id, c.year, c.make, c.model, c.license_plate
               FROM expense_requests r
               JOIN expense_request_entries e ON e.request_id = r.id
               JOIN cars c ON c.id = e.car_id
              WHERE r.source = 'manager' AND r.status = 'pending'
              ORDER BY r.id DESC`
          )
          .all<{
            id: number;
            created_at: string;
            car_id: number;
            amount_cents: number;
            maintenance_item_id: number | null;
            owner_id: number;
            year: number;
            make: string;
            model: string;
            license_plate: string;
          }>()
      ).results;
      for (const row of managerRows) {
        approvals.push({
          kind: "manager_request",
          id: Number(row.id),
          position: null,
          itemId: row.maintenance_item_id === null || row.maintenance_item_id === undefined ? null : Number(row.maintenance_item_id),
          carId: Number(row.car_id),
          car: maintenanceCarLabel({
            year: Number(row.year),
            make: row.make,
            model: row.model,
            licensePlate: row.license_plate,
          }),
          ownerId: Number(row.owner_id),
          amountCents: Number(row.amount_cents),
          stage: "pending",
          submittedAt: row.created_at,
        });
      }
    }

    const iso = nowIso(now);
    const batchRows = (
      await db
        .prepare(
          `SELECT r.id, r.created_at, r.expires_at, e.position, e.car_id, e.amount_cents, e.maintenance_item_id, e.decision,
                  c.owner_id, c.year, c.make, c.model, c.license_plate
             FROM expense_requests r
             JOIN expense_request_entries e ON e.request_id = r.id
             JOIN cars c ON c.id = e.car_id
            WHERE r.source = 'agent' AND r.status = 'pending' AND e.decision = 'pending'
            ORDER BY r.id DESC, e.position ASC`
        )
        .all<{
          id: number;
          created_at: string;
          expires_at: string | null;
          position: number;
          car_id: number;
          amount_cents: number;
          maintenance_item_id: number | null;
          decision: string;
          owner_id: number;
          year: number;
          make: string;
          model: string;
          license_plate: string;
        }>()
    ).results;
    for (const row of batchRows) {
      if (row.expires_at !== null && row.expires_at <= iso) continue;
      approvals.push({
        kind: "agent_batch_line",
        id: Number(row.id),
        position: Number(row.position),
        itemId:
          row.maintenance_item_id === null || row.maintenance_item_id === undefined ? null : Number(row.maintenance_item_id),
        carId: Number(row.car_id),
        car: maintenanceCarLabel({
          year: Number(row.year),
          make: row.make,
          model: row.model,
          licensePlate: row.license_plate,
        }),
        ownerId: Number(row.owner_id),
        amountCents: Number(row.amount_cents),
        stage: "pending",
        submittedAt: row.created_at,
      });
    }
  } catch (error) {
    if (isMissingSchema(error)) return json({ error: "conflict", reason: "migration_pending" }, 409);
    throw error;
  }

  return json({ status: "pending", approvals, pendingCount: approvals.length });
}
