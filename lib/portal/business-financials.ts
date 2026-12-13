/**
 * Admin business financials (migration 0033): the business's own books, admin only.
 *
 *   GET    /api/portal/admin/business-financials[?period=all|ytd | ?month=YYYY-MM]
 *   POST   /api/portal/admin/business-financials/expenses
 *   PATCH  /api/portal/admin/business-financials/expenses/:id
 *   DELETE /api/portal/admin/business-financials/expenses/:id
 *   POST   /api/portal/admin/business-financials/revenues
 *   PATCH  /api/portal/admin/business-financials/revenues/:id
 *   DELETE /api/portal/admin/business-financials/revenues/:id
 *
 * Gross business revenue = management fees on portal trips (rolled up from every car's monthly statement,
 * the same managementFeeCents the statements book, before any manager share) + retained extras (0035: Turo Extras and
 * Wheelbase add-ons after the toll/fuel guard, kept 100% by Panamerica and never owner income; counted trips, by the
 * month of the trip end date) + renter reimbursements (PR #128: tolls, gas, EV charging the renter paid back, which
 * PR #128 takes out of owner money; Turo trips.reimbursement_cents by trip end month, and Wheelbase toll/fuel Manual
 * Charge deposits matched by the same linkReimbursementPayments rule the statements use, by deposit month) + manual
 * business revenue rows. The toll/fuel outlays themselves are logged as operating expenses (Helm logs tolls), so a
 * reimbursed outlay nets to zero in net profit and an unrecovered one shows as a cost.
 *
 * Both auto-rolled-up trip lines (retained extras and renter reimbursements) start on BUSINESS_ROLLUP_START
 * (2026-11-01, the owner-statement accounting window): earlier trips and deposits are never counted, not even in
 * All time.
 *
 * Business expenses = manager pay on portal trips + operating expenses (business_expenses rows). Manager pay is
 * each manager's accrued share exactly as the manager pages figure it (managerAccrual in managers.ts: the trip's
 * management fee times the rate in effect on the trip's start date, plus the delivery share, rounded half up per
 * trip, with that manager's month locks), summed across managers per month. Net profit = gross business revenue -
 * business expenses. Car expenses, owner costs, manager reimbursements and owner payouts are never counted here.
 *
 * The routes run behind the admin gate in routeAdmin (handler.ts), so the caller is already a signed-in admin.
 * Owners and managers stop at not_admin; team and payout tokens never reach /api/portal/admin. Responses are
 * built field by field (an allowlist), never a spread of a database row.
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import { DEFAULT_LEDGER_START_DATE } from "./ledger-start";
import { listAllAssignments, listAllRates, listManagers, managerAccrual } from "./managers";
import { reimbursementColumnReady, tripMoneyColumns } from "./reimbursements";
import { fleetManagementFeesByMonth } from "./statement-store";
import { paymentInputsForTrips } from "./wheelbase-payments";

export const BUSINESS_FINANCIALS_PATH = "/api/portal/admin/business-financials";
export const BUSINESS_NAME_MAX = 120;
export const BUSINESS_CATEGORY_MAX = 60;
export const BUSINESS_NOTE_MAX = 500;
export const BUSINESS_AMOUNT_MAX_CENTS = 100_000_000;
export const MANAGEMENT_FEES_LABEL = "Management fees (portal trips)";
export const MANAGER_PAY_LABEL = "Manager pay (portal trips)";
export const RETAINED_EXTRAS_LABEL = "Retained extras (portal trips)";
export const RENTER_REIMBURSEMENTS_LABEL = "Renter reimbursements (tolls / fuel / EV)";
/** First day the auto-rolled-up trip lines (retained extras, renter reimbursements) count: the owner-statement window. */
export const BUSINESS_ROLLUP_START = DEFAULT_LEDGER_START_DATE;

export type BusinessKind = "expenses" | "revenues";
const TABLE: Record<BusinessKind, string> = { expenses: "business_expenses", revenues: "business_revenues" };

export type BusinessEntryWrite = {
  name: string;
  category: string;
  amountCents: number;
  entryDate: string;
  note: string | null;
};

export type BusinessEntryJson = BusinessEntryWrite & {
  id: number;
  createdAt: string;
  updatedAt: string;
};

export type BusinessPeriod =
  | { kind: "all"; label: string; month: null; start: null; end: null }
  | { kind: "ytd"; label: string; month: null; start: string; end: string }
  | { kind: "month"; label: string; month: string; start: string; end: string };

export type BusinessSummary = {
  managementFeeCents: number;
  manualRevenueCents: number;
  /** Turo Extras + Wheelbase add-ons after the toll/fuel guard (0035). 0 before migration 0035. */
  retainedExtrasCents: number;
  /** Turo reimbursement_cents + matched Wheelbase toll/fuel deposits (PR #128), from BUSINESS_ROLLUP_START. */
  renterReimbursementsCents: number;
  /**
   * managementFeeCents + retainedExtrasCents + renterReimbursementsCents + manualRevenueCents. The fee is before any
   * manager share.
   */
  grossRevenueCents: number;
  managerPayCents: number;
  operatingExpensesCents: number;
  /** managerPayCents + operatingExpensesCents. */
  totalExpensesCents: number;
  /** grossRevenueCents - totalExpensesCents. */
  netProfitCents: number;
};

export type BusinessFinancialsJson = {
  period: BusinessPeriod;
  today: string;
  summary: BusinessSummary;
  managementFees: { label: string; months: { month: string; feeCents: number }[] };
  /** Totals per month only: no manager, owner, car or trip identifiers. */
  managerPay: { label: string; months: { month: string; payCents: number }[] };
  /** Totals per month only. Empty before migration 0035. */
  retainedExtras: { label: string; months: { month: string; extrasCents: number }[] };
  /** Totals per month only (Turo and Wheelbase parts plus their sum). No trip, booking, renter or car identifiers. */
  renterReimbursements: {
    label: string;
    months: { month: string; turoCents: number; wheelbaseCents: number; reimbursementCents: number }[];
  };
  expenses: BusinessEntryJson[];
  revenues: BusinessEntryJson[];
};

type FieldErrors = Record<string, string>;
type Parsed<T> = { ok: true; value: T } | { ok: false; fields: FieldErrors };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRealDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? String(y + 1) + "-01" : String(y) + "-" + String(m + 1).padStart(2, "0");
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return MONTH_NAMES[m - 1] + " " + y;
}

/** Period from the query: ?month=YYYY-MM wins, else ?period=all|ytd. Default all time. end is exclusive. */
export function parseBusinessPeriod(params: URLSearchParams, today: string): Parsed<BusinessPeriod> {
  const monthRaw = params.get("month");
  if (monthRaw !== null && monthRaw.trim() !== "") {
    const month = monthRaw.trim();
    if (!MONTH.test(month)) return { ok: false, fields: { month: "Use a month as YYYY-MM." } };
    return { ok: true, value: { kind: "month", label: monthLabel(month), month, start: month + "-01", end: nextMonth(month) + "-01" } };
  }
  const period = (params.get("period") ?? "all").trim().toLowerCase();
  if (period === "" || period === "all") {
    return { ok: true, value: { kind: "all", label: "All time", month: null, start: null, end: null } };
  }
  if (period === "ytd") {
    const year = today.slice(0, 4);
    return {
      ok: true,
      value: { kind: "ytd", label: year + " year to date", month: null, start: year + "-01-01", end: String(Number(year) + 1) + "-01-01" },
    };
  }
  return { ok: false, fields: { period: "Use period=all or period=ytd, or month=YYYY-MM." } };
}

function cleanText(value: unknown, field: string, label: string, max: number, fields: FieldErrors): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    fields[field] = "Enter a " + label + ".";
    return undefined;
  }
  const text = value.trim().replace(/\s+/g, " ");
  if (text.length > max) {
    fields[field] = "Keep the " + label + " to " + max + " characters or fewer.";
    return undefined;
  }
  return text;
}

function cleanAmount(value: unknown, fields: FieldErrors): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > BUSINESS_AMOUNT_MAX_CENTS) {
    fields.amountCents = "Enter an amount greater than zero, in whole cents.";
    return undefined;
  }
  return value;
}

function cleanDate(value: unknown, fields: FieldErrors): string | undefined {
  if (typeof value !== "string" || !isRealDate(value.trim())) {
    fields.entryDate = "Use a date as YYYY-MM-DD.";
    return undefined;
  }
  return value.trim();
}

function cleanNote(value: unknown, fields: FieldErrors): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fields.note = "The note must be text.";
    return undefined;
  }
  const text = value.trim();
  if (text.length > BUSINESS_NOTE_MAX) {
    fields.note = "Keep the note to " + BUSINESS_NOTE_MAX + " characters or fewer.";
    return undefined;
  }
  return text.length === 0 ? null : text;
}

const WRITE_KEYS = new Set(["name", "category", "amountCents", "entryDate", "note"]);

/** Create: name, category, amountCents, entryDate required; note optional. Unknown keys are refused. */
export function parseBusinessEntryCreate(body: unknown): Parsed<BusinessEntryWrite> {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) if (!WRITE_KEYS.has(key)) fields[key] = "Unknown field.";
  const name = cleanText(body.name, "name", "name", BUSINESS_NAME_MAX, fields);
  const category = cleanText(body.category, "category", "category", BUSINESS_CATEGORY_MAX, fields);
  const amountCents = cleanAmount(body.amountCents, fields);
  const entryDate = cleanDate(body.entryDate, fields);
  const note = cleanNote(body.note, fields);
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, value: { name: name!, category: category!, amountCents: amountCents!, entryDate: entryDate!, note: note ?? null } };
}

/** Patch: any subset of the create fields, at least one. */
export function parseBusinessEntryPatch(body: unknown): Parsed<Partial<BusinessEntryWrite>> {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  const keys = Object.keys(body);
  for (const key of keys) if (!WRITE_KEYS.has(key)) fields[key] = "Unknown field.";
  if (keys.length === 0) fields.body = "Send at least one field to change.";
  const value: Partial<BusinessEntryWrite> = {};
  if ("name" in body) value.name = cleanText(body.name, "name", "name", BUSINESS_NAME_MAX, fields);
  if ("category" in body) value.category = cleanText(body.category, "category", "category", BUSINESS_CATEGORY_MAX, fields);
  if ("amountCents" in body) value.amountCents = cleanAmount(body.amountCents, fields);
  if ("entryDate" in body) value.entryDate = cleanDate(body.entryDate, fields);
  if ("note" in body) {
    const note = cleanNote(body.note, fields);
    if (note !== undefined) value.note = note;
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, value };
}

/**
 * Pure: the summary math. Net profit = (management fees + retained extras + renter reimbursements + manual revenue) -
 * (manager pay + operating expenses).
 */
export function businessSummary(
  managementFeeCents: number,
  manualRevenueCents: number,
  managerPayCents: number,
  operatingExpensesCents: number,
  retainedExtrasCents = 0,
  renterReimbursementsCents = 0
): BusinessSummary {
  const grossRevenueCents = managementFeeCents + retainedExtrasCents + renterReimbursementsCents + manualRevenueCents;
  const totalExpensesCents = managerPayCents + operatingExpensesCents;
  return {
    managementFeeCents,
    manualRevenueCents,
    retainedExtrasCents,
    renterReimbursementsCents,
    grossRevenueCents,
    managerPayCents,
    operatingExpensesCents,
    totalExpensesCents,
    netProfitCents: grossRevenueCents - totalExpensesCents,
  };
}

/** Pure: statement months that fall inside the period (all time keeps every month). */
export function feeMonthsInPeriod<T extends { month: string }>(months: T[], period: BusinessPeriod): T[] {
  if (period.kind === "all") return months;
  const startMonth = period.start.slice(0, 7);
  const endMonth = period.end.slice(0, 7);
  return months.filter((row) => row.month >= startMonth && row.month < endMonth);
}

// ---------- store ----------

/**
 * Manager pay per month across every manager, oldest first, through the current month. Each manager's accrual is
 * managerAccrual() with that manager's own rates, assignments and month locks, exactly as GET /api/portal/admin/managers
 * builds it; only the per-month shareCents totals leave this function. Months with no pay are left out.
 */
export async function fleetManagerPayByMonth(db: PortalD1, currentMonth: string): Promise<{ month: string; payCents: number }[]> {
  const [managers, assignments, allRates] = await Promise.all([listManagers(db), listAllAssignments(db), listAllRates(db)]);
  const byMonth = new Map<string, number>();
  for (const manager of managers) {
    const id = Number(manager.id);
    const mine = assignments.filter((row) => Number(row.manager_id) === id);
    if (mine.length === 0) continue;
    const rates = allRates.filter((row) => Number(row.manager_id) === id);
    const accrual = await managerAccrual(db, rates, mine, id);
    for (const row of accrual.months) {
      if (row.month > currentMonth || row.shareCents === 0) continue;
      byMonth.set(row.month, (byMonth.get(row.month) ?? 0) + row.shareCents);
    }
  }
  return [...byMonth.entries()]
    .filter(([, payCents]) => payCents !== 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([month, payCents]) => ({ month, payCents }));
}

type Row = {
  id: number;
  name: string;
  category: string;
  amount_cents: number;
  entry_date: string;
  note: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = "id, name, category, amount_cents, entry_date, note, created_at, updated_at";

export function isMissingBusinessTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?business_(expenses|revenues)/i.test(message);
}

export function businessEntryJson(row: Row): BusinessEntryJson {
  return {
    id: Number(row.id),
    name: row.name,
    category: row.category,
    amountCents: Number(row.amount_cents),
    entryDate: row.entry_date,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function listEntries(db: PortalD1, kind: BusinessKind, period: BusinessPeriod): Promise<Row[]> {
  const table = TABLE[kind];
  if (period.kind === "all") {
    const result = await db.prepare("SELECT " + COLUMNS + " FROM " + table + " ORDER BY entry_date DESC, id DESC").bind().all<Row>();
    return result.results;
  }
  const result = await db
    .prepare("SELECT " + COLUMNS + " FROM " + table + " WHERE entry_date >= ? AND entry_date < ? ORDER BY entry_date DESC, id DESC")
    .bind(period.start, period.end)
    .all<Row>();
  return result.results;
}

async function getEntry(db: PortalD1, kind: BusinessKind, id: number): Promise<Row | null> {
  return db.prepare("SELECT " + COLUMNS + " FROM " + TABLE[kind] + " WHERE id = ?").bind(id).first<Row>();
}

async function insertEntry(db: PortalD1, kind: BusinessKind, entry: BusinessEntryWrite, actorId: number): Promise<number> {
  const result = await db
    .prepare(
      "INSERT INTO " + TABLE[kind] + " (name, category, amount_cents, entry_date, note, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(entry.name, entry.category, entry.amountCents, entry.entryDate, entry.note, actorId, actorId)
    .run();
  return Number(result.meta.last_row_id);
}

async function updateEntry(db: PortalD1, kind: BusinessKind, id: number, entry: BusinessEntryWrite, actorId: number): Promise<void> {
  await db
    .prepare(
      "UPDATE " + TABLE[kind] +
        " SET name = ?, category = ?, amount_cents = ?, entry_date = ?, note = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
    )
    .bind(entry.name, entry.category, entry.amountCents, entry.entryDate, entry.note, actorId, id)
    .run();
}

/**
 * Retained extras per month (0035), oldest first, through the current month: SUM(trips.extras_cents) of counted trips
 * by the month of COALESCE(end_date, start_date), the same month money reports use, from BUSINESS_ROLLUP_START on.
 * Empty before migration 0035.
 */
export async function fleetRetainedExtrasByMonth(db: PortalD1, currentMonth: string): Promise<{ month: string; extrasCents: number }[]> {
  if ((await tripMoneyColumns(db)) !== "0035") return [];
  const rows = (
    await db
      .prepare(
        "SELECT substr(COALESCE(end_date, start_date), 1, 7) AS month, COALESCE(SUM(extras_cents), 0) AS cents FROM trips " +
          "WHERE counts_as_income = 1 AND extras_cents > 0 AND COALESCE(end_date, start_date) >= ? GROUP BY month ORDER BY month"
      )
      .bind(BUSINESS_ROLLUP_START)
      .all<{ month: string; cents: number }>()
  ).results;
  return rows
    .filter((row) => row.month <= currentMonth && Number(row.cents) > 0)
    .map((row) => ({ month: row.month, extrasCents: Number(row.cents) }));
}

/**
 * Renter reimbursements per month (PR #128), oldest first, through the current month, from BUSINESS_ROLLUP_START on:
 *
 *   Turo:       SUM(trips.reimbursement_cents) of counted Turo trips, by the month of COALESCE(end_date, start_date)
 *               (the statement month). 0 before migration 0034.
 *   Wheelbase:  the Manual Charge payments of counted Wheelbase trips that paymentInputsForTrips flags as reimbursements
 *               (linkReimbursementPayments: deposit of a successful toll/fuel renter charge attempt), the exact payments
 *               withoutReimbursements takes out of owner statements, by the month of the deposit date (the transaction
 *               date while the deposit is pending). Empty before migrations 0027 / 0031.
 */
export async function fleetRenterReimbursementsByMonth(
  db: PortalD1,
  currentMonth: string
): Promise<{ month: string; turoCents: number; wheelbaseCents: number; reimbursementCents: number }[]> {
  const turo = new Map<string, number>();
  const wheelbase = new Map<string, number>();
  if (await reimbursementColumnReady(db)) {
    const rows = (
      await db
        .prepare(
          "SELECT substr(COALESCE(end_date, start_date), 1, 7) AS month, COALESCE(SUM(reimbursement_cents), 0) AS cents FROM trips " +
            "WHERE platform = 'turo' AND counts_as_income = 1 AND reimbursement_cents > 0 AND COALESCE(end_date, start_date) >= ? " +
            "GROUP BY month ORDER BY month"
        )
        .bind(BUSINESS_ROLLUP_START)
        .all<{ month: string; cents: number }>()
    ).results;
    for (const row of rows) turo.set(row.month, Number(row.cents));
  }
  const wbTrips = (
    await db
      .prepare("SELECT DISTINCT external_trip_id FROM trips WHERE platform = 'wheelbase' AND counts_as_income = 1 AND external_trip_id IS NOT NULL")
      .all<{ external_trip_id: string }>()
  ).results;
  if (wbTrips.length > 0) {
    const payments = await paymentInputsForTrips(
      db,
      wbTrips.map((row) => ({ platform: "wheelbase", externalTripId: String(row.external_trip_id) }))
    );
    for (const list of payments.values()) {
      for (const payment of list) {
        if (!payment.reimbursement) continue;
        const date = payment.depositDate ?? payment.txnDate;
        if (!date || date < BUSINESS_ROLLUP_START) continue;
        const month = date.slice(0, 7);
        wheelbase.set(month, (wheelbase.get(month) ?? 0) + payment.payoutCents);
      }
    }
  }
  return [...new Set([...turo.keys(), ...wheelbase.keys()])]
    .filter((month) => month <= currentMonth)
    .sort()
    .map((month) => {
      const turoCents = Math.max(0, turo.get(month) ?? 0);
      const wheelbaseCents = Math.max(0, wheelbase.get(month) ?? 0);
      return { month, turoCents, wheelbaseCents, reimbursementCents: turoCents + wheelbaseCents };
    })
    .filter((row) => row.reimbursementCents > 0);
}

async function deleteEntry(db: PortalD1, kind: BusinessKind, id: number): Promise<boolean> {
  const result = await db.prepare("DELETE FROM " + TABLE[kind] + " WHERE id = ?").bind(id).run();
  return result.meta.changes > 0;
}

export async function businessFinancials(db: PortalD1, period: BusinessPeriod, today: string): Promise<BusinessFinancialsJson> {
  const currentMonth = today.slice(0, 7);
  const [expenseRows, revenueRows, feeMonths, payMonths, extrasMonths, reimbursementMonths] = await Promise.all([
    listEntries(db, "expenses", period),
    listEntries(db, "revenues", period),
    fleetManagementFeesByMonth(db, currentMonth),
    fleetManagerPayByMonth(db, currentMonth),
    fleetRetainedExtrasByMonth(db, currentMonth),
    fleetRenterReimbursementsByMonth(db, currentMonth),
  ]);
  const extras = feeMonthsInPeriod(extrasMonths, period);
  const reimbursements = feeMonthsInPeriod(reimbursementMonths, period);
  const months = feeMonthsInPeriod(feeMonths, period);
  const pay = feeMonthsInPeriod(payMonths, period);
  const sum = (rows: Row[]) => rows.reduce((total, row) => total + Number(row.amount_cents), 0);
  return {
    period,
    today,
    summary: businessSummary(
      months.reduce((total, row) => total + row.feeCents, 0),
      sum(revenueRows),
      pay.reduce((total, row) => total + row.payCents, 0),
      sum(expenseRows),
      extras.reduce((total, row) => total + row.extrasCents, 0),
      reimbursements.reduce((total, row) => total + row.reimbursementCents, 0)
    ),
    managementFees: { label: MANAGEMENT_FEES_LABEL, months: months.map((row) => ({ month: row.month, feeCents: row.feeCents })) },
    managerPay: { label: MANAGER_PAY_LABEL, months: pay.map((row) => ({ month: row.month, payCents: row.payCents })) },
    retainedExtras: { label: RETAINED_EXTRAS_LABEL, months: extras.map((row) => ({ month: row.month, extrasCents: row.extrasCents })) },
    renterReimbursements: {
      label: RENTER_REIMBURSEMENTS_LABEL,
      months: reimbursements.map((row) => ({
        month: row.month,
        turoCents: row.turoCents,
        wheelbaseCents: row.wheelbaseCents,
        reimbursementCents: row.reimbursementCents,
      })),
    },
    expenses: expenseRows.map(businessEntryJson),
    revenues: revenueRows.map(businessEntryJson),
  };
}

// ---------- routes ----------

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function migrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

function constraintError(error: unknown): Response | null {
  const message = error instanceof Error ? error.message : String(error);
  if (/CHECK constraint failed/i.test(message)) return validationError({ body: "That entry is not valid." });
  return null;
}

export type BusinessFinancialsDeps = { today?: string };

/** Returns null when the path is not this route. The caller must already have checked is_admin. */
export async function routeAdminBusinessFinancials(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number,
  deps: BusinessFinancialsDeps = {}
): Promise<Response | null> {
  if (path !== BUSINESS_FINANCIALS_PATH && !path.startsWith(BUSINESS_FINANCIALS_PATH + "/")) return null;
  try {
    return await routeInner(request, db, path.slice(BUSINESS_FINANCIALS_PATH.length), method, actorId, deps);
  } catch (error) {
    if (isMissingBusinessTable(error)) return migrationPending();
    const denied = constraintError(error);
    if (denied) return denied;
    throw error;
  }
}

async function routeInner(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  actorId: number,
  deps: BusinessFinancialsDeps
): Promise<Response> {
  if (rest === "") {
    if (method !== "GET") return methodNotAllowed("GET");
    const today = deps.today ?? todayEastern();
    const parsed = parseBusinessPeriod(new URL(request.url).searchParams, today);
    if (!parsed.ok) return validationError(parsed.fields);
    return json(await businessFinancials(db, parsed.value, today));
  }

  const listMatch = rest.match(/^\/(expenses|revenues)$/);
  if (listMatch) {
    const kind = listMatch[1] as BusinessKind;
    if (method !== "POST") return methodNotAllowed("POST");
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseBusinessEntryCreate(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    const id = await insertEntry(db, kind, parsed.value, actorId);
    const row = await getEntry(db, kind, id);
    if (!row) return json({ error: "server_error" }, 500);
    return json({ entry: businessEntryJson(row) }, 201);
  }

  const entryMatch = rest.match(/^\/(expenses|revenues)\/([^/]+)$/);
  if (!entryMatch) return notFound();
  const kind = entryMatch[1] as BusinessKind;
  if (!/^[1-9]\d*$/.test(entryMatch[2])) return notFound();
  const id = Number(entryMatch[2]);
  if (!Number.isSafeInteger(id)) return notFound();

  if (method === "PATCH") {
    const existing = await getEntry(db, kind, id);
    if (!existing) return notFound();
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseBusinessEntryPatch(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    const current = businessEntryJson(existing);
    const next: BusinessEntryWrite = {
      name: parsed.value.name ?? current.name,
      category: parsed.value.category ?? current.category,
      amountCents: parsed.value.amountCents ?? current.amountCents,
      entryDate: parsed.value.entryDate ?? current.entryDate,
      note: parsed.value.note !== undefined ? parsed.value.note : current.note,
    };
    await updateEntry(db, kind, id, next, actorId);
    const row = await getEntry(db, kind, id);
    if (!row) return notFound();
    return json({ entry: businessEntryJson(row) });
  }

  if (method === "DELETE") {
    const removed = await deleteEntry(db, kind, id);
    if (!removed) return notFound();
    return json({ ok: true });
  }

  return methodNotAllowed("PATCH, DELETE");
}
