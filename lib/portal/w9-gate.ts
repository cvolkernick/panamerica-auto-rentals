/**
 * W-9 payout gate. A payee at or over $600 in a calendar year needs a W-9 on file
 * (a row in w9_forms, the same "on file" the admin W-9 list uses) before more
 * payouts can be recorded. Amounts due are unchanged; only creating a payout is held.
 *
 * The hold checks the paid date's year and the current ET year, so dating a payout in another
 * year does not skip the current year's $600 check.
 *
 * YTD is paid owner payouts plus paid manager payouts for the same login account,
 * because one W-9 covers that person. Calendar year is the payment date's year
 * (paid_date / manager payout date). January 1 starts a new year at $0.
 *
 * Override logging uses migration 0057. Until that table exists, the hold still
 * works and an override answers 409 migration_pending.
 */
import { listOwnedCars } from "./db";
import type { D1Prepared, PortalD1 } from "./d1";
import { json } from "./http";
import { currentMonthEastern, todayEastern } from "./ledger";
import { managerPayoutDue } from "./manager-ledger";
import { findManagerRole, listAssignmentsForManager, listRates, type ManagerRow } from "./managers";
import { fleetStatement } from "./statement-store";
import { getW9Row } from "./w9-store";
import {
  W9_HEADS_UP_CENTS,
  W9_OVERRIDE_REASON_MAX,
  W9_OVERRIDE_REASON_MIN,
  W9_THRESHOLD_CENTS,
  type W9BannerKind,
} from "./w9-gate-copy";

export {
  W9_BANNER_HEADS_UP,
  W9_BANNER_REQUIRED,
  W9_GATE_PATH,
  W9_HEADS_UP_CENTS,
  W9_OVERRIDE_REASON_MAX,
  W9_OVERRIDE_REASON_MIN,
  W9_THRESHOLD_CENTS,
  type W9BannerKind,
} from "./w9-gate-copy";

export type W9GateStatus = {
  year: number;
  ytdPayoutsCents: number;
  thresholdCents: number;
  headsUpCents: number;
  w9OnFile: boolean;
  w9Required: boolean;
  banner: W9BannerKind;
  amountDueCents: number;
  submitPath: string;
};

export type W9PayoutHold = {
  blocked: boolean;
  year: number;
  ytdPayoutsCents: number;
  projectedYtdCents: number;
  amountCents: number;
  w9OnFile: boolean;
  accountId: number | null;
};

export type W9OverrideWrite = {
  override: boolean;
  reason: string | null;
};

function yearBounds(year: number): { start: string; end: string } {
  return { start: `${year}-01-01`, end: `${year + 1}-01-01` };
}

export function calendarYearOf(date: string): number {
  return Number(date.slice(0, 4));
}

export function currentCalendarYear(now = new Date()): number {
  return Number(todayEastern(now).slice(0, 4));
}

function isMissingTable(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return new RegExp(`no such table:?\\s*(\\w+\\.)?${table}`, "i").test(message);
}

async function w9StorageReady(db: PortalD1): Promise<boolean> {
  const probe = await getW9Row(db, 1);
  return probe !== "migration_pending";
}

/** Same rule as the admin W-9 list: a stored form is on file. Missing 0015 means the gate stays off. */
export async function w9OnFileForAccount(db: PortalD1, accountId: number | null): Promise<boolean> {
  if (accountId === null) return false;
  const row = await getW9Row(db, accountId);
  if (row === "migration_pending" || row === null) return false;
  return true;
}

async function sumOwnerPayouts(db: PortalD1, ownerId: number, year: number): Promise<number> {
  const { start, end } = yearBounds(year);
  try {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(p.amount_cents), 0) AS cents
         FROM payouts p LEFT JOIN cars c ON c.id = p.car_id
         WHERE (p.owner_id = ? OR (p.owner_id IS NULL AND c.owner_id = ?))
           AND p.paid_date >= ? AND p.paid_date < ?`
      )
      .bind(ownerId, ownerId, start, end)
      .first<{ cents: number }>();
    return Number(row?.cents ?? 0);
  } catch (error) {
    if (isMissingTable(error, "payouts")) return 0;
    throw error;
  }
}

async function sumManagerPayoutsForAccount(db: PortalD1, accountId: number, year: number): Promise<number> {
  const { start, end } = yearBounds(year);
  try {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(mp.amount_cents), 0) AS cents
         FROM manager_payouts mp
         JOIN managers m ON m.id = mp.manager_id
         WHERE m.account_id = ? AND mp.date >= ? AND mp.date < ?`
      )
      .bind(accountId, start, end)
      .first<{ cents: number }>();
    return Number(row?.cents ?? 0);
  } catch (error) {
    if (isMissingTable(error, "manager_payouts") || isMissingTable(error, "managers")) return 0;
    throw error;
  }
}

async function sumManagerPayoutsForManager(db: PortalD1, managerId: number, year: number): Promise<number> {
  const { start, end } = yearBounds(year);
  try {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS cents
         FROM manager_payouts WHERE manager_id = ? AND date >= ? AND date < ?`
      )
      .bind(managerId, start, end)
      .first<{ cents: number }>();
    return Number(row?.cents ?? 0);
  } catch (error) {
    if (isMissingTable(error, "manager_payouts")) return 0;
    throw error;
  }
}

/** Paid payouts in `year` for this login: owner payouts plus manager payouts on the same account. */
export async function ytdPayoutsForAccount(db: PortalD1, accountId: number, year: number): Promise<number> {
  const [owner, manager] = await Promise.all([
    sumOwnerPayouts(db, accountId, year),
    sumManagerPayoutsForAccount(db, accountId, year),
  ]);
  return owner + manager;
}

export async function ytdPayoutsForOwner(db: PortalD1, ownerId: number, year: number): Promise<number> {
  return ytdPayoutsForAccount(db, ownerId, year);
}

export async function ytdPayoutsForManager(db: PortalD1, manager: ManagerRow, year: number): Promise<number> {
  if (manager.account_id != null) return ytdPayoutsForAccount(db, Number(manager.account_id), year);
  return sumManagerPayoutsForManager(db, Number(manager.id), year);
}

async function ownerAmountDueCents(db: PortalD1, ownerId: number): Promise<number> {
  const cars = await listOwnedCars(db, ownerId);
  if (cars.length === 0) return 0;
  const month = currentMonthEastern();
  const data = await fleetStatement(db, cars, month, month, ownerId);
  return Math.max(0, Number(data.amountDueCents) || 0);
}

async function managerAmountDueCents(db: PortalD1, manager: ManagerRow): Promise<number> {
  const [rates, assignments] = await Promise.all([
    listRates(db, Number(manager.id)),
    listAssignmentsForManager(db, Number(manager.id)),
  ]);
  const due = await managerPayoutDue(db, manager, rates, assignments);
  return Math.max(0, Number(due.owedCents) || 0);
}

async function amountDueForAccount(db: PortalD1, accountId: number): Promise<number> {
  const manager = await findManagerRole(db, accountId);
  const [ownerDue, managerDue] = await Promise.all([
    ownerAmountDueCents(db, accountId),
    manager ? managerAmountDueCents(db, manager) : Promise.resolve(0),
  ]);
  return ownerDue + managerDue;
}

function bannerFor(w9OnFile: boolean, ytd: number, amountDue: number): W9BannerKind {
  if (w9OnFile) return "none";
  if (ytd >= W9_THRESHOLD_CENTS || ytd + amountDue >= W9_THRESHOLD_CENTS) return "required";
  if (ytd >= W9_HEADS_UP_CENTS) return "heads_up";
  return "none";
}

export async function w9GateStatusForAccount(
  db: PortalD1,
  accountId: number,
  options: { now?: Date; submitPath?: string } = {}
): Promise<W9GateStatus> {
  const year = currentCalendarYear(options.now);
  const [w9OnFile, ytdPayoutsCents, amountDueCents] = await Promise.all([
    w9OnFileForAccount(db, accountId),
    ytdPayoutsForAccount(db, accountId, year),
    amountDueForAccount(db, accountId),
  ]);
  const ready = await w9StorageReady(db);
  const banner = ready ? bannerFor(w9OnFile, ytdPayoutsCents, amountDueCents) : "none";
  return {
    year,
    ytdPayoutsCents,
    thresholdCents: W9_THRESHOLD_CENTS,
    headsUpCents: W9_HEADS_UP_CENTS,
    w9OnFile,
    w9Required: banner === "required",
    banner,
    amountDueCents,
    submitPath: options.submitPath ?? "/owner/account/#w9",
  };
}

/**
 * The hold looks at the paid date's calendar year and at the current calendar year in ET.
 * Owner payout dates are not limited to today, so a date in another year must not move a payout
 * out of the current year's $600 check. The year with the larger year-to-date total decides,
 * and that year is the one reported and logged.
 */
async function holdAcrossYears(
  paidDate: string,
  amountCents: number,
  w9OnFile: boolean,
  ready: boolean,
  accountId: number | null,
  ytdFor: (year: number) => Promise<number>,
  now = new Date()
): Promise<W9PayoutHold> {
  const paidYear = calendarYearOf(paidDate);
  const currentYear = currentCalendarYear(now);
  const years = paidYear === currentYear ? [paidYear] : [paidYear, currentYear];
  let year = paidYear;
  let ytdPayoutsCents = -1;
  for (const candidate of years) {
    const ytd = await ytdFor(candidate);
    if (ytd > ytdPayoutsCents) {
      ytdPayoutsCents = ytd;
      year = candidate;
    }
  }
  const projectedYtdCents = ytdPayoutsCents + amountCents;
  return {
    blocked: ready && !w9OnFile && projectedYtdCents >= W9_THRESHOLD_CENTS,
    year,
    ytdPayoutsCents,
    projectedYtdCents,
    amountCents,
    w9OnFile,
    accountId,
  };
}

export async function w9HoldForOwnerPayout(
  db: PortalD1,
  ownerId: number,
  paidDate: string,
  amountCents: number
): Promise<W9PayoutHold> {
  const w9OnFile = await w9OnFileForAccount(db, ownerId);
  const ready = await w9StorageReady(db);
  return holdAcrossYears(paidDate, amountCents, w9OnFile, ready, ownerId, (year) =>
    ytdPayoutsForOwner(db, ownerId, year)
  );
}

export async function w9HoldForManagerPayout(
  db: PortalD1,
  manager: ManagerRow,
  paidDate: string,
  amountCents: number
): Promise<W9PayoutHold> {
  const accountId = manager.account_id == null ? null : Number(manager.account_id);
  const w9OnFile = await w9OnFileForAccount(db, accountId);
  const ready = await w9StorageReady(db);
  return holdAcrossYears(paidDate, amountCents, w9OnFile, ready, accountId, (year) =>
    ytdPayoutsForManager(db, manager, year)
  );
}

export function w9RequiredResponse(hold: W9PayoutHold): Response {
  const ytd = (hold.ytdPayoutsCents / 100).toFixed(2);
  const projected = (hold.projectedYtdCents / 100).toFixed(2);
  return json(
    {
      error: "w9_required",
      reason: `A W-9 is required before this payout can be recorded. Year-to-date payouts for ${hold.year} are $${ytd}; this payout would bring the total to $${projected}. Nothing was saved.`,
      ytdPayoutsCents: hold.ytdPayoutsCents,
      projectedYtdCents: hold.projectedYtdCents,
      amountCents: hold.amountCents,
      thresholdCents: W9_THRESHOLD_CENTS,
      year: hold.year,
    },
    409
  );
}

export function parseW9Override(body: unknown): { ok: true; value: W9OverrideWrite } | { ok: false; fields: Record<string, string> } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: true, value: { override: false, reason: null } };
  }
  const record = body as Record<string, unknown>;
  const flagged = record.w9Override === true;
  if (!flagged) return { ok: true, value: { override: false, reason: null } };
  const raw = record.w9OverrideReason;
  if (typeof raw !== "string") {
    return { ok: false, fields: { w9OverrideReason: "Enter a reason for recording this payout without a W-9 on file." } };
  }
  const reason = raw.replace(/\s+/g, " ").trim();
  if (reason.length < W9_OVERRIDE_REASON_MIN || reason.length > W9_OVERRIDE_REASON_MAX) {
    return {
      ok: false,
      fields: {
        w9OverrideReason: `Use ${W9_OVERRIDE_REASON_MIN} to ${W9_OVERRIDE_REASON_MAX} characters explaining why this payout can be recorded.`,
      },
    };
  }
  return { ok: true, value: { override: true, reason } };
}

function isMissingOverrideTable(error: unknown): boolean {
  return isMissingTable(error, "w9_payout_overrides");
}

export async function overrideTableReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT 1 AS ok FROM w9_payout_overrides LIMIT 1`).first();
    return true;
  } catch (error) {
    if (isMissingOverrideTable(error)) return false;
    throw error;
  }
}


/** Team/MCP read fields. Never includes W-9 form data or a tax ID. */
export async function w9TeamFieldsForOwner(
  db: PortalD1,
  ownerId: number,
  now = new Date()
): Promise<{ w9_required: boolean; ytd_payouts: number }> {
  const status = await w9GateStatusForAccount(db, ownerId, { now });
  return { w9_required: status.w9Required, ytd_payouts: status.ytdPayoutsCents };
}

export async function w9TeamFieldsForManager(
  db: PortalD1,
  manager: ManagerRow,
  now = new Date()
): Promise<{ w9_required: boolean; ytd_payouts: number }> {
  const year = currentCalendarYear(now);
  const accountId = manager.account_id == null ? null : Number(manager.account_id);
  const [w9OnFile, ytd, due] = await Promise.all([
    w9OnFileForAccount(db, accountId),
    ytdPayoutsForManager(db, manager, year),
    managerAmountDueCents(db, manager),
  ]);
  const ownerDue = accountId === null ? 0 : await ownerAmountDueCents(db, accountId);
  const ready = await w9StorageReady(db);
  return {
    w9_required: ready && bannerFor(w9OnFile, ytd, due + ownerDue) === "required",
    ytd_payouts: ytd,
  };
}

export async function w9AdminFieldsForOwner(
  db: PortalD1,
  ownerId: number,
  now = new Date()
): Promise<{ w9OnFile: boolean; w9Required: boolean; ytdPayoutsCents: number; year: number }> {
  const status = await w9GateStatusForAccount(db, ownerId, { now });
  return {
    w9OnFile: status.w9OnFile,
    w9Required: status.w9Required,
    ytdPayoutsCents: status.ytdPayoutsCents,
    year: status.year,
  };
}

export async function w9AdminFieldsForManager(
  db: PortalD1,
  manager: ManagerRow,
  now = new Date()
): Promise<{ w9OnFile: boolean; w9Required: boolean; ytdPayoutsCents: number; year: number }> {
  const team = await w9TeamFieldsForManager(db, manager, now);
  const accountId = manager.account_id == null ? null : Number(manager.account_id);
  return {
    w9OnFile: await w9OnFileForAccount(db, accountId),
    w9Required: team.w9_required,
    ytdPayoutsCents: team.ytd_payouts,
    year: currentCalendarYear(now),
  };
}

export async function routeSelfW9Gate(
  db: PortalD1,
  method: string,
  accountId: number,
  submitPath: string
): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
  return json(await w9GateStatusForAccount(db, accountId, { submitPath }));
}

export type W9OverrideLogRow = {
  accountId: number | null;
  payeeKind: "owner" | "manager";
  payeeId: number;
  payoutKind: "owner" | "manager";
  year: number;
  ytdBeforeCents: number;
  amountCents: number;
  reason: string;
  createdBy: number;
  nowIso?: string;
};

/**
 * Writes the payout and its override log row in one D1 batch (one transaction), so an overridden
 * payout can never exist without its log row. The log row takes the payout id from
 * last_insert_rowid(), which inside the batch is the id of the payout inserted just before it
 * (the payout insert triggers only abort; they insert nothing). Returns the new payout id.
 */
export async function insertPayoutWithW9Override(
  db: PortalD1,
  payoutStatement: D1Prepared,
  row: W9OverrideLogRow
): Promise<number> {
  if (typeof db.batch !== "function") throw new Error("d1_batch_required");
  const logStatement = db
    .prepare(
      `INSERT INTO w9_payout_overrides (
         account_id, payee_kind, payee_id, payout_kind, payout_id, year,
         ytd_before_cents, amount_cents, reason, created_at, created_by
       ) VALUES (?, ?, ?, ?, last_insert_rowid(), ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.accountId,
      row.payeeKind,
      row.payeeId,
      row.payoutKind,
      row.year,
      row.ytdBeforeCents,
      row.amountCents,
      row.reason,
      row.nowIso ?? new Date().toISOString(),
      row.createdBy
    );
  const results = (await db.batch([payoutStatement, logStatement])) as { meta?: { last_row_id?: number } }[];
  return Number(results[0]?.meta?.last_row_id);
}
