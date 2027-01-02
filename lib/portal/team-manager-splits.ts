/**
 * Team connector manager split history. Read-only.
 *
 *   GET /api/portal/team/managers/:id/splits
 *
 * Splits are the dated manager_share_rates rows from migration 0008:
 * share_bps, effective_from, created_at, created_by. A trip uses the rate in
 * effect on its start date. This route does not write.
 *
 * Full or read token. Expense tokens 403 manager_money_scope. Payout tokens
 * never reach here (payout_token_scope).
 */
import type { PortalD1 } from "./d1";
import { json } from "./http";
import { getManager } from "./managers";
import { redactTeamText } from "./team-guard";

type TeamSplitScope = "full" | "read" | "expense" | "payout" | "ops_payout";

const SPLITS_REST = /^\/managers\/([1-9]\d*)\/splits$/;

export type SplitHistoryRow = {
  id: number;
  share_bps: number;
  effective_from: string;
  created_at: string;
  created_by: number;
};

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

export function isTeamManagerSplitPath(rest: string): boolean {
  return SPLITS_REST.test(rest);
}

/** actor is the creating admin id. note is always null: 0008 stores no note. */
export function splitJson(row: SplitHistoryRow) {
  return {
    rate: Number(row.share_bps),
    effectiveDate: row.effective_from,
    createdAt: row.created_at,
    actor: redactTeamText(`admin:${Number(row.created_by)}`),
    note: null,
  };
}

async function listSplitRows(db: PortalD1, managerId: number): Promise<SplitHistoryRow[]> {
  const result = await db
    .prepare(
      `SELECT id, share_bps, effective_from, created_at, created_by
         FROM manager_share_rates WHERE manager_id = ? ORDER BY effective_from, id`
    )
    .bind(managerId)
    .all<SplitHistoryRow>();
  return result.results;
}

export async function routeTeamManagerSplits(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  scope: TeamSplitScope
): Promise<Response | null> {
  const match = SPLITS_REST.exec(rest);
  if (!match) return null;
  if (scope !== "full" && scope !== "read") return managerMoneyForbidden();
  if (method !== "GET") return methodNotAllowed("GET");
  const id = Number(match[1]);
  const manager = await getManager(db, id);
  if (!manager) return json({ error: "manager_not_found" }, 404);
  const rows = await listSplitRows(db, id);
  return json({ managerId: id, splits: rows.map(splitJson) });
}
