/**
 * Read-only team view of manager money.
 *
 *   GET /api/portal/team/managers/:id
 *   GET /api/portal/team/managers/:id/ledger?from&to&limit
 *   GET /api/portal/team/managers/:id/payout-due
 *
 * Full and read team tokens only, same as business financials. Balances come from
 * the same managerAccrual / buildManagerBalances / managerPayoutDue path the admin
 * and manager UIs use. No writes, no emails, no bank or account numbers.
 */
import { readAccountSmsAdmin, teamSmsJson } from "./account-sms";
import type { PortalD1 } from "./d1";
import { json, validationError } from "./http";
import { currentMonthEastern, monthBounds, todayEastern } from "./ledger";
import {
  listCarFloors,
  listMoneyForManager,
  loadLedgerRows,
  managerPayoutDue,
  payoutCounts,
  payoutToCounted,
  reimbursementCounts,
  reimbursementToCounted,
  type ManagerPayoutRow,
} from "./manager-ledger";
import {
  getManager,
  isRealDate,
  listAssignmentsForManager,
  listRates,
  managerAccrual,
  type ManagerRow,
} from "./managers";
import { redactTeamText } from "./team-guard";
import { w9TeamFieldsForManager } from "./w9-gate";

type TeamMoneyScope = "full" | "read" | "expense" | "payout" | "ops_payout";

const MANAGER_ONE = /^\/managers\/([1-9]\d*)$/;
const MANAGER_LEDGER = /^\/managers\/([1-9]\d*)\/ledger$/;
const MANAGER_PAYOUT_DUE = /^\/managers\/([1-9]\d*)\/payout-due$/;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

export type TeamManagerLedgerStatus = "owed" | "paid" | "pending" | "declined" | "excluded";

export type TeamManagerLedgerEntry = {
  date: string;
  description: string;
  amountCents: number;
  status: TeamManagerLedgerStatus;
  kind: "share" | "reimbursement" | "payout";
  maintenanceItemId: number | null;
  expenseId: number | null;
  reimbursementId: number | null;
  payoutId: number | null;
  runningBalanceOwedCents: number;
};

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function managerMoneyForbidden(): Response {
  return json(
    {
      error: "forbidden",
      reason: "manager_money_scope",
      detail: "Manager balances, ledger, and amount due need the full or read team token. Nothing was read.",
    },
    403
  );
}

function canReadManagerMoney(scope: TeamMoneyScope): boolean {
  return scope === "full" || scope === "read";
}

function lastDayOfMonth(month: string, today: string): string {
  const endExclusive = monthBounds(month).end;
  const end = new Date(`${endExclusive}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  const last = end.toISOString().slice(0, 10);
  return month === today.slice(0, 7) && today < last ? today : last;
}

async function moneyForOne(db: PortalD1, manager: ManagerRow) {
  const month = currentMonthEastern();
  const id = Number(manager.id);
  const [rates, assignments, floors, tables] = await Promise.all([
    listRates(db, id),
    listAssignmentsForManager(db, id),
    listCarFloors(db),
    loadLedgerRows(db, id),
  ]);
  const accrual = await managerAccrual(db, rates, assignments, id);
  const money = listMoneyForManager({
    shareByMonth: accrual.months,
    reimbursements: tables.reimbursements,
    payouts: tables.payouts,
    floors,
    month,
    currentMonth: month,
  });
  return { rates, assignments, floors, tables, accrual, money };
}

async function requestLinks(
  db: PortalD1,
  managerId: number
): Promise<Map<number, { expenseId: number | null; maintenanceItemId: number | null }>> {
  const out = new Map<number, { expenseId: number | null; maintenanceItemId: number | null }>();
  try {
    const rows = (
      await db
        .prepare(
          `SELECT r.id AS reimbursement_id, e.expense_id, e.maintenance_item_id
             FROM manager_reimbursements r
             LEFT JOIN expense_request_entries e ON e.request_id = r.request_id
            WHERE r.manager_id = ?`
        )
        .bind(managerId)
        .all<{ reimbursement_id: number; expense_id: number | null; maintenance_item_id: number | null }>()
    ).results;
    for (const row of rows) {
      out.set(Number(row.reimbursement_id), {
        expenseId: row.expense_id === null || row.expense_id === undefined ? null : Number(row.expense_id),
        maintenanceItemId:
          row.maintenance_item_id === null || row.maintenance_item_id === undefined ? null : Number(row.maintenance_item_id),
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such column/i.test(message)) throw error;
  }
  return out;
}

function parseDateParam(raw: string | null, key: string): { ok: true; value: string | null } | { ok: false; response: Response } {
  if (raw === null || raw === "") return { ok: true, value: null };
  if (!isRealDate(raw)) return { ok: false, response: validationError({ [key]: "Use a real date as YYYY-MM-DD." }) };
  return { ok: true, value: raw };
}

function parseLimit(raw: string | null): { ok: true; value: number } | { ok: false; response: Response } {
  if (raw === null || raw === "") return { ok: true, value: DEFAULT_LIMIT };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return { ok: false, response: validationError({ limit: "Use a positive whole number." }) };
  return { ok: true, value: Math.min(n, MAX_LIMIT) };
}

function reimbursementStatus(
  status: string,
  counted: boolean,
  date: string,
  today: string
): TeamManagerLedgerStatus {
  if (status === "declined") return "declined";
  if (status !== "approved") return "pending";
  if (!counted || date > today) return "excluded";
  return "owed";
}

async function ledgerEntries(
  db: PortalD1,
  manager: ManagerRow,
  from: string | null,
  to: string | null,
  limit: number
): Promise<{ entries: TeamManagerLedgerEntry[]; endingOwedCents: number; owedCents: number; truncated: boolean }> {
  const loaded = await moneyForOne(db, manager);
  const today = todayEastern();
  const currentMonth = currentMonthEastern();
  const links = await requestLinks(db, Number(manager.id));

  type Raw = Omit<TeamManagerLedgerEntry, "runningBalanceOwedCents"> & { counts: boolean; sort: string };
  const raw: Raw[] = [];

  for (const monthRow of loaded.accrual.months) {
    if (monthRow.month > currentMonth || monthRow.shareCents === 0) continue;
    const date = lastDayOfMonth(monthRow.month, today);
    raw.push({
      date,
      description: `Share for ${monthRow.month}`,
      amountCents: monthRow.shareCents,
      status: "owed",
      kind: "share",
      maintenanceItemId: null,
      expenseId: null,
      reimbursementId: null,
      payoutId: null,
      counts: date <= today,
      sort: `1-${monthRow.month}`,
    });
  }

  for (const row of loaded.tables.reimbursements) {
    const counted = reimbursementToCounted(row, loaded.floors);
    const counts = reimbursementCounts(counted) && row.date <= today;
    const link = links.get(Number(row.id));
    raw.push({
      date: row.date,
      description: redactTeamText(row.description),
      amountCents: Number(row.amount_cents),
      status: reimbursementStatus(row.status, reimbursementCounts(counted), row.date, today),
      kind: "reimbursement",
      maintenanceItemId: link?.maintenanceItemId ?? null,
      expenseId: link?.expenseId ?? null,
      reimbursementId: Number(row.id),
      payoutId: null,
      counts,
      sort: `2-${row.date}-${String(row.id).padStart(8, "0")}`,
    });
  }

  for (const row of loaded.tables.payouts) {
    const counts = payoutCounts(payoutToCounted(row)) && row.date <= today;
    raw.push({
      date: row.date,
      description: redactTeamText(row.note?.trim() ? row.note : "Payout"),
      amountCents: Number(row.amount_cents),
      status: "paid",
      kind: "payout",
      maintenanceItemId: null,
      expenseId: null,
      reimbursementId: null,
      payoutId: Number(row.id),
      counts,
      sort: `3-${row.date}-${String(row.id).padStart(8, "0")}`,
    });
  }

  raw.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.sort < b.sort ? -1 : 1));

  let running = 0;
  const all: TeamManagerLedgerEntry[] = [];
  for (const row of raw) {
    if (row.counts) {
      if (row.kind === "payout") running -= row.amountCents;
      else running += row.amountCents;
    }
    all.push({
      date: row.date,
      description: row.description,
      amountCents: row.amountCents,
      status: row.status,
      kind: row.kind,
      maintenanceItemId: row.maintenanceItemId,
      expenseId: row.expenseId,
      reimbursementId: row.reimbursementId,
      payoutId: row.payoutId,
      runningBalanceOwedCents: running,
    });
  }

  const filtered = all.filter((row) => (from === null || row.date >= from) && (to === null || row.date <= to));
  const truncated = filtered.length > limit;
  const entries = truncated ? filtered.slice(filtered.length - limit) : filtered;
  return {
    entries,
    endingOwedCents: loaded.money.endingOwedCents,
    owedCents: loaded.money.balanceOwedCents,
    truncated,
  };
}

function lastPayout(payouts: ManagerPayoutRow[]): { date: string; amountCents: number; id: number } | null {
  const counted = payouts.filter((row) => payoutCounts(payoutToCounted(row)));
  if (counted.length === 0) return null;
  const last = [...counted].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : Number(b.id) - Number(a.id)))[0];
  return { id: Number(last.id), date: last.date, amountCents: Number(last.amount_cents) };
}

function paidThisMonth(payouts: ManagerPayoutRow[], month: string): number {
  return payouts
    .filter((row) => payoutCounts(payoutToCounted(row)) && row.date.slice(0, 7) === month)
    .reduce((sum, row) => sum + Number(row.amount_cents), 0);
}

export async function routeTeamManagerLedger(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  scope: TeamMoneyScope
): Promise<Response | null> {
  const one = MANAGER_ONE.exec(rest);
  const ledger = MANAGER_LEDGER.exec(rest);
  const due = MANAGER_PAYOUT_DUE.exec(rest);
  if (!one && !ledger && !due) return null;
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
  if (!canReadManagerMoney(scope)) return managerMoneyForbidden();

  const id = Number((one ?? ledger ?? due)![1]);
  const manager = await getManager(db, id);
  if (!manager) return json({ error: "manager_not_found" }, 404);

  if (one) {
    const loaded = await moneyForOne(db, manager);
    const sms =
      manager.account_id == null
        ? teamSmsJson({
            phone: null,
            smsOptIn: false,
            smsOptInAt: null,
            smsOptOutAt: null,
            smsConsentVersion: null,
            smsConsentSource: null,
          })
        : teamSmsJson(await readAccountSmsAdmin(db, Number(manager.account_id)));
    return json({
      manager: {
        id,
        name: manager.name,
        active: true,
        balanceOwedCents: loaded.money.balanceOwedCents,
        endingOwedCents: loaded.money.endingOwedCents,
        ...sms,
        ...(await w9TeamFieldsForManager(db, manager)),
      },
    });
  }

  if (due) {
    const [rates, assignments, tables] = await Promise.all([
      listRates(db, id),
      listAssignmentsForManager(db, id),
      loadLedgerRows(db, id),
    ]);
    const payoutDue = await managerPayoutDue(db, manager, rates, assignments);
    return json({
      managerId: id,
      name: manager.name,
      amountDueCents: payoutDue.owedCents,
      owedCents: payoutDue.owedCents,
      endingOwedCents: payoutDue.endingOwedCents,
      paidSoFarCents: payoutDue.paidSoFarCents,
      partialsPaidCents: paidThisMonth(tables.payouts, payoutDue.month),
      lastPayout: lastPayout(tables.payouts),
      month: payoutDue.month,
      monthShareCents: payoutDue.monthShareCents,
      monthReimbursementCents: payoutDue.monthReimbursementCents,
      monthPayoutCents: payoutDue.monthPayoutCents,
      accruedShareCents: payoutDue.accruedShareCents,
      approvedExpenseCents: payoutDue.approvedExpenseCents,
      overpaidCents: payoutDue.overpaidCents,
      ledgerReady: payoutDue.ledgerReady,
      ...(await w9TeamFieldsForManager(db, manager)),
    });
  }

  const params = new URL(request.url).searchParams;
  const from = parseDateParam(params.get("from"), "from");
  if (!from.ok) return from.response;
  const to = parseDateParam(params.get("to"), "to");
  if (!to.ok) return to.response;
  if (from.value && to.value && from.value > to.value) {
    return validationError({ from: "from must be on or before to." });
  }
  const limit = parseLimit(params.get("limit"));
  if (!limit.ok) return limit.response;
  const built = await ledgerEntries(db, manager, from.value, to.value, limit.value);
  return json({
    managerId: id,
    name: manager.name,
    from: from.value,
    to: to.value,
    limit: limit.value,
    truncated: built.truncated,
    owedCents: built.owedCents,
    endingOwedCents: built.endingOwedCents,
    entries: built.entries,
  });
}
