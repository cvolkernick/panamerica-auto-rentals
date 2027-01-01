/**
 * Admin manager ledger.
 *
 * Pay is the existing share of the company fee only (managers.ts). There is no
 * stipend. Unpaid share and approved reimbursements are one owed balance:
 *
 *   opening = prior month's ending (0 the first month that counts)
 *   closing = opening + share accrued this month + approved reimbursements
 *   ending  = closing - payouts this month
 *   owed    = max(0, ending)
 *
 * A negative ending is an overpayment and carries forward. Payout rows are never
 * rewritten when a later trip import changes a fee. Pending and declined
 * reimbursements do not change owed.
 *
 * FE-25 posts an approved reimbursement when an admin approves a manager expense
 * request (manager-expense-requests.ts). Pending and declined rows still do not
 * count. This module's own write always stores 'approved'. request_id, when the
 * column exists, ties that row to the request so it cannot be deleted.
 */
import type { PortalD1 } from "./d1";
import { getCarByPlateKey } from "./db";
import { json } from "./http";
import { currentMonthEastern, monthBounds, todayEastern } from "./ledger";
import { beforeLedgerStartMessage, carLedgerStart, DEFAULT_LEDGER_START_DATE, ledgerStartDate } from "./ledger-start";
import {
  bpsToPercentLabel,
  isRealDate,
  managerAccrual,
  managerJson,
  type AccrualTrip,
  type AssignmentRow,
  type ManagerRow,
  type RateRow,
} from "./managers";
import { FEE_TIERS, nextMonth, tripStatementMonth } from "./statement";
import type { MonthAdjustment } from "./payout-statements";
import { normalizePlateKey } from "./car-path";

export const MANAGER_PAYOUT_NOTE_MAX = 80;
export const MANAGER_REIMBURSEMENT_DESCRIPTION_MAX = 200;

const PLATE_PATTERN = /^[A-Z0-9]+(?:[ -][A-Z0-9]+)*$/;
const REIMBURSEMENT_STATUSES = ["pending", "approved", "declined"] as const;
export type ReimbursementStatus = (typeof REIMBURSEMENT_STATUSES)[number];

export type ManagerPayoutWrite = { date: string; amountCents: number; note: string | null };
export type ManagerReimbursementWrite = {
  date: string;
  amountCents: number;
  description: string;
  plate: string | null;
};

type FieldErrors = Record<string, string>;
type Parsed<T> = { ok: true; value: T } | { ok: false; fields: FieldErrors };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMissingManagerLedgerTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?manager_(payouts|reimbursements)/i.test(message);
}

export function isReimbursementStatus(value: string): value is ReimbursementStatus {
  return (REIMBURSEMENT_STATUSES as readonly string[]).includes(value);
}

function parseAmountCents(value: unknown, fields: FieldErrors): number | undefined {
  let amount: number;
  if (typeof value === "number") amount = value;
  else if (typeof value === "string" && /^[1-9]\d*$/.test(value.trim())) amount = Number(value.trim());
  else {
    fields.amountCents = "Enter a positive whole number of cents.";
    return;
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    fields.amountCents = "Enter a positive whole number of cents.";
    return;
  }
  return amount;
}

function parseEntryDate(value: unknown, fields: FieldErrors, today: string): string | undefined {
  if (!isRealDate(value)) {
    fields.date = "Use a real date as YYYY-MM-DD.";
    return;
  }
  if (value > today) {
    fields.date = "Use today or an earlier date.";
    return;
  }
  return value;
}

/** Rejects emails, phone numbers, and long digit runs so payment details never land here. */
function parsePlainText(
  value: unknown,
  fields: FieldErrors,
  key: string,
  max: number,
  required: boolean
): string | null | undefined {
  if (value === null || value === undefined || value === "") {
    if (required) fields[key] = "Enter a description.";
    return required ? undefined : null;
  }
  if (typeof value !== "string") {
    fields[key] = "Enter text.";
    return;
  }
  const text = value.trim().replace(/\s+/g, " ");
  if (!text) {
    if (required) fields[key] = "Enter a description.";
    return required ? undefined : null;
  }
  if (/[\u0000-\u001F]/.test(text) || text.length > max) {
    fields[key] = `Use ${max} characters or fewer.`;
    return;
  }
  if (/@/.test(text) || /\d[\d\s-]{5,}\d/.test(text)) {
    fields[key] = "Leave out account numbers, emails, and phone numbers.";
    return;
  }
  return text;
}

function parseOptionalPlate(value: unknown, fields: FieldErrors): string | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    fields.plate = "Enter a license plate, or leave it blank.";
    return;
  }
  const plate = value.trim().toUpperCase().replace(/\s+/g, " ");
  if (!plate) return null;
  if (plate.length > 12 || !PLATE_PATTERN.test(plate)) {
    fields.plate = "Enter a plate using letters, numbers, spaces, or hyphens (12 characters max).";
    return;
  }
  return plate;
}

export function parseManagerPayout(body: unknown, today: string): Parsed<ManagerPayoutWrite> {
  if (!isRecord(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const fields: FieldErrors = {};
  const date = parseEntryDate(body.date, fields, today);
  const amountCents = parseAmountCents(body.amountCents, fields);
  const note = parsePlainText(body.note, fields, "note", MANAGER_PAYOUT_NOTE_MAX, false);
  if (Object.keys(fields).length > 0 || date === undefined || amountCents === undefined || note === undefined) {
    return { ok: false, fields };
  }
  return { ok: true, value: { date, amountCents, note } };
}

/**
 * Admin record of an already-approved reimbursement. A status other than
 * approved is refused: pending and declined rows are for the later FE-25 queue,
 * not this form.
 */
export function parseManagerReimbursement(body: unknown, today: string): Parsed<ManagerReimbursementWrite> {
  if (!isRecord(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const fields: FieldErrors = {};
  if ("status" in body && body.status !== "approved") {
    fields.status = "This page records an approved reimbursement. Pending claims are a later step.";
  }
  const date = parseEntryDate(body.date, fields, today);
  const amountCents = parseAmountCents(body.amountCents, fields);
  const description = parsePlainText(
    body.description,
    fields,
    "description",
    MANAGER_REIMBURSEMENT_DESCRIPTION_MAX,
    true
  );
  const plate = parseOptionalPlate(body.plate, fields);
  if (
    Object.keys(fields).length > 0 ||
    date === undefined ||
    amountCents === undefined ||
    description === undefined ||
    description === null ||
    plate === undefined
  ) {
    return { ok: false, fields };
  }
  return { ok: true, value: { date, amountCents, description, plate } };
}

export type CountedReimbursement = {
  date: string;
  amountCents: number;
  status: string;
  /** Rows dated before this day do not count. Defaults to the portal ledger start. */
  countFrom?: string;
};

export type CountedPayout = {
  date: string;
  amountCents: number;
  countFrom?: string;
};

export type ManagerMonthBalance = {
  month: string;
  openingOwedCents: number;
  shareCents: number;
  reimbursementCents: number;
  /** opening + share + approved reimbursements, before this month's payouts. */
  closingCents: number;
  payoutCents: number;
  /** closing - payouts. Carries to next month, positive or negative. */
  endingOwedCents: number;
  /** max(0, ending). */
  owedCents: number;
  /** max(0, -ending): the company paid more than the balance supports. */
  overpaidCents: number;
  open: boolean;
};

function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function reimbursementCounts(row: CountedReimbursement): boolean {
  if (row.status !== "approved") return false;
  return row.date >= (row.countFrom ?? DEFAULT_LEDGER_START_DATE);
}

export function payoutCounts(row: CountedPayout): boolean {
  return row.date >= (row.countFrom ?? DEFAULT_LEDGER_START_DATE);
}

function emptyBalance(month: string, currentMonth: string, opening = 0): ManagerMonthBalance {
  return {
    month,
    openingOwedCents: opening,
    shareCents: 0,
    reimbursementCents: 0,
    closingCents: opening,
    payoutCents: 0,
    endingOwedCents: opening,
    owedCents: Math.max(0, opening),
    overpaidCents: Math.max(0, -opening),
    open: month >= currentMonth,
  };
}

/**
 * One balance per month from the first month that counts through `throughMonth`.
 * The first month opens at 0. Months after `throughMonth` are ignored, so a later
 * payout cannot change an earlier ending. Non-approved reimbursements are ignored.
 */
export function buildManagerBalances(input: {
  shareByMonth: readonly { month: string; shareCents: number }[];
  reimbursements: readonly CountedReimbursement[];
  payouts: readonly CountedPayout[];
  throughMonth: string;
  currentMonth: string;
}): ManagerMonthBalance[] {
  const share = new Map<string, number>();
  for (const row of input.shareByMonth) {
    if (row.month > input.throughMonth) continue;
    share.set(row.month, (share.get(row.month) ?? 0) + row.shareCents);
  }
  const reimbursements = new Map<string, number>();
  for (const row of input.reimbursements) {
    if (!reimbursementCounts(row)) continue;
    const month = monthOf(row.date);
    if (month > input.throughMonth) continue;
    reimbursements.set(month, (reimbursements.get(month) ?? 0) + row.amountCents);
  }
  const payouts = new Map<string, number>();
  for (const row of input.payouts) {
    if (!payoutCounts(row)) continue;
    const month = monthOf(row.date);
    if (month > input.throughMonth) continue;
    payouts.set(month, (payouts.get(month) ?? 0) + row.amountCents);
  }
  const months = [...share.keys(), ...reimbursements.keys(), ...payouts.keys()];
  if (months.length === 0) return [emptyBalance(input.throughMonth, input.currentMonth)];
  const first = months.reduce((min, month) => (month < min ? month : min));
  const out: ManagerMonthBalance[] = [];
  let opening = 0;
  for (let month = first; month <= input.throughMonth; month = nextMonth(month)) {
    const shareCents = share.get(month) ?? 0;
    const reimbursementCents = reimbursements.get(month) ?? 0;
    const payoutCents = payouts.get(month) ?? 0;
    const closing = opening + shareCents + reimbursementCents;
    const ending = closing - payoutCents;
    out.push({
      month,
      openingOwedCents: opening,
      shareCents,
      reimbursementCents,
      closingCents: closing,
      payoutCents,
      endingOwedCents: ending,
      owedCents: Math.max(0, ending),
      overpaidCents: Math.max(0, -ending),
      open: month >= input.currentMonth,
    });
    opening = ending;
  }
  return out;
}

export function balanceThrough(
  balances: readonly ManagerMonthBalance[],
  month: string,
  currentMonth: string
): ManagerMonthBalance {
  return balances.find((row) => row.month === month) ?? emptyBalance(month, currentMonth);
}

/** Rates that apply on at least one day of the month, oldest first. */
export function shareRatesCoveringMonth(
  rates: readonly { share_bps: number; effective_from: string }[],
  month: string
): { shareBps: number; effectiveFrom: string }[] {
  const start = `${month}-01`;
  const end = monthBounds(month).end;
  const sorted = [...rates].sort((a, b) => (a.effective_from < b.effective_from ? -1 : a.effective_from > b.effective_from ? 1 : 0));
  let inEffect: { shareBps: number; effectiveFrom: string } | null = null;
  const during: { shareBps: number; effectiveFrom: string }[] = [];
  for (const rate of sorted) {
    const point = { shareBps: Number(rate.share_bps), effectiveFrom: rate.effective_from };
    if (rate.effective_from <= start) inEffect = point;
    else if (rate.effective_from < end) during.push(point);
  }
  return inEffect ? [inEffect, ...during] : during;
}

export function shareMathLine(rates: readonly { shareBps: number; effectiveFrom: string }[]): string {
  const tiers = FEE_TIERS.map((tier) => `${bpsToPercentLabel(tier.bps)} (${tier.label.toLowerCase()})`).join(", ");
  const rateText =
    rates.length === 0
      ? "No share rate is in effect this month."
      : rates.length === 1
        ? `This manager's rate is ${bpsToPercentLabel(rates[0].shareBps)} from ${rates[0].effectiveFrom}.`
        : `This manager's rates this month: ${rates.map((rate) => `${bpsToPercentLabel(rate.shareBps)} from ${rate.effectiveFrom}`).join(", ")}.`;
  return `Company fee tiers: ${tiers}. ${rateText} Share is the fee times that rate, rounded half up to the cent, using the rate in effect on the trip's start date.`;
}

export type MonthCarEarning = {
  carId: number;
  tripCount: number;
  incomeCents: number;
  feeCents: number;
  shareCents: number;
};

/** Trips already attributed by buildManagerAccrual, clipped to one month. */
export function earningsForMonth(trips: readonly AccrualTrip[], month: string): {
  trips: AccrualTrip[];
  cars: MonthCarEarning[];
} {
  const rows = trips.filter((trip) => tripStatementMonth(trip) === month);
  const cars = new Map<number, MonthCarEarning>();
  for (const trip of rows) {
    const car = cars.get(trip.carId) ?? {
      carId: trip.carId,
      tripCount: 0,
      incomeCents: 0,
      feeCents: 0,
      shareCents: 0,
    };
    if (trip.countsAsTrip !== false) car.tripCount += 1;
    car.incomeCents += trip.incomeCents;
    car.feeCents += trip.feeCents;
    car.shareCents += trip.shareCents;
    cars.set(trip.carId, car);
  }
  return {
    trips: rows,
    cars: [...cars.values()].sort((a, b) => a.carId - b.carId),
  };
}

// ---------- store ----------

export type ManagerPayoutRow = {
  id: number;
  manager_id: number;
  date: string;
  amount_cents: number;
  note: string | null;
  created_at: string;
};

export type ManagerReimbursementRow = {
  id: number;
  manager_id: number;
  plate: string | null;
  date: string;
  amount_cents: number;
  description: string;
  status: string;
  created_at: string;
};

export type CarFloor = { id: number; plate: string; ledgerStart: string };

const PAYOUT_COLUMNS = "id, manager_id, date, amount_cents, note, created_at";
const REIMBURSEMENT_COLUMNS = "id, manager_id, plate, date, amount_cents, description, status, created_at";

export function payoutToCounted(row: ManagerPayoutRow): CountedPayout {
  return {
    date: row.date,
    amountCents: Number(row.amount_cents),
    countFrom: DEFAULT_LEDGER_START_DATE,
  };
}

export function floorForPlate(plate: string | null, floors: readonly CarFloor[]): string {
  if (!plate) return DEFAULT_LEDGER_START_DATE;
  const key = normalizePlateKey(plate);
  const car = floors.find((row) => normalizePlateKey(row.plate) === key);
  return car ? car.ledgerStart : DEFAULT_LEDGER_START_DATE;
}

export function reimbursementToCounted(row: ManagerReimbursementRow, floors: readonly CarFloor[]): CountedReimbursement {
  return {
    date: row.date,
    amountCents: Number(row.amount_cents),
    status: row.status,
    countFrom: floorForPlate(row.plate, floors),
  };
}

export async function managerLedgerReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT 1 AS ok FROM manager_payouts LIMIT 1`).first();
    await db.prepare(`SELECT 1 AS ok FROM manager_reimbursements LIMIT 1`).first();
    return true;
  } catch (error) {
    if (isMissingManagerLedgerTable(error)) return false;
    throw error;
  }
}

export async function listCarFloors(db: PortalD1): Promise<CarFloor[]> {
  try {
    const result = await db
      .prepare(`SELECT id, license_plate, ledger_start_date FROM cars`)
      .all<{ id: number; license_plate: string; ledger_start_date: string | null }>();
    return result.results.map((row) => ({
      id: Number(row.id),
      plate: row.license_plate,
      ledgerStart: ledgerStartDate(row.ledger_start_date),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such column:?\s*(\w+\.)?ledger_start_date/i.test(message)) throw error;
    const result = await db.prepare(`SELECT id, license_plate FROM cars`).all<{ id: number; license_plate: string }>();
    return result.results.map((row) => ({
      id: Number(row.id),
      plate: row.license_plate,
      ledgerStart: DEFAULT_LEDGER_START_DATE,
    }));
  }
}

async function listPayoutRows(db: PortalD1, managerId: number | null): Promise<ManagerPayoutRow[]> {
  const sql =
    managerId === null
      ? `SELECT ${PAYOUT_COLUMNS} FROM manager_payouts ORDER BY date, id`
      : `SELECT ${PAYOUT_COLUMNS} FROM manager_payouts WHERE manager_id = ? ORDER BY date, id`;
  const statement = db.prepare(sql);
  const result = managerId === null ? await statement.all<ManagerPayoutRow>() : await statement.bind(managerId).all<ManagerPayoutRow>();
  return result.results;
}

async function listReimbursementRows(db: PortalD1, managerId: number | null): Promise<ManagerReimbursementRow[]> {
  const sql =
    managerId === null
      ? `SELECT ${REIMBURSEMENT_COLUMNS} FROM manager_reimbursements ORDER BY date, id`
      : `SELECT ${REIMBURSEMENT_COLUMNS} FROM manager_reimbursements WHERE manager_id = ? ORDER BY date, id`;
  const statement = db.prepare(sql);
  const result =
    managerId === null
      ? await statement.all<ManagerReimbursementRow>()
      : await statement.bind(managerId).all<ManagerReimbursementRow>();
  return result.results;
}

export async function loadLedgerRows(
  db: PortalD1,
  managerId: number | null
): Promise<{ payouts: ManagerPayoutRow[]; reimbursements: ManagerReimbursementRow[]; ready: boolean }> {
  if (!(await managerLedgerReady(db))) return { payouts: [], reimbursements: [], ready: false };
  const [payouts, reimbursements] = await Promise.all([
    listPayoutRows(db, managerId),
    listReimbursementRows(db, managerId),
  ]);
  return { payouts, reimbursements, ready: true };
}

export function payoutJson(row: ManagerPayoutRow) {
  return {
    id: Number(row.id),
    managerId: Number(row.manager_id),
    date: row.date,
    amountCents: Number(row.amount_cents),
    note: row.note,
    createdAt: row.created_at,
  };
}

export function reimbursementJson(row: ManagerReimbursementRow) {
  return {
    id: Number(row.id),
    managerId: Number(row.manager_id),
    plate: row.plate,
    date: row.date,
    amountCents: Number(row.amount_cents),
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
  };
}

export type ManagerPayoutJson = ReturnType<typeof payoutJson>;
export type ManagerReimbursementJson = ReturnType<typeof reimbursementJson>;

export async function insertManagerPayout(
  db: PortalD1,
  managerId: number,
  write: ManagerPayoutWrite,
  actorId: number
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO manager_payouts (manager_id, date, amount_cents, note, created_by) VALUES (?, ?, ?, ?, ?)`
    )
    .bind(managerId, write.date, write.amountCents, write.note, actorId)
    .run();
  return Number(result.meta.last_row_id);
}

/**
 * Always status = 'approved'. FE-25 should insert 'pending' through its own
 * path and update this row's status; it should not need a new table.
 */
export async function insertManagerReimbursement(
  db: PortalD1,
  managerId: number,
  write: ManagerReimbursementWrite,
  actorId: number
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO manager_reimbursements (manager_id, plate, date, amount_cents, description, status, created_by)
       VALUES (?, ?, ?, ?, ?, 'approved', ?)`
    )
    .bind(managerId, write.plate, write.date, write.amountCents, write.description, actorId)
    .run();
  return Number(result.meta.last_row_id);
}

export async function deleteManagerPayout(db: PortalD1, managerId: number, id: number): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM manager_payouts WHERE id = ? AND manager_id = ?`)
    .bind(id, managerId)
    .run();
  return Number(result.meta.changes ?? 0);
}

export async function deleteManagerReimbursement(db: PortalD1, managerId: number, id: number): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM manager_reimbursements WHERE id = ? AND manager_id = ?`)
    .bind(id, managerId)
    .run();
  return Number(result.meta.changes ?? 0);
}

export async function getManagerPayout(db: PortalD1, managerId: number, id: number): Promise<ManagerPayoutRow | null> {
  return db
    .prepare(`SELECT ${PAYOUT_COLUMNS} FROM manager_payouts WHERE id = ? AND manager_id = ?`)
    .bind(id, managerId)
    .first<ManagerPayoutRow>();
}

export async function getManagerReimbursement(
  db: PortalD1,
  managerId: number,
  id: number
): Promise<ManagerReimbursementRow | null> {
  return db
    .prepare(`SELECT ${REIMBURSEMENT_COLUMNS} FROM manager_reimbursements WHERE id = ? AND manager_id = ?`)
    .bind(id, managerId)
    .first<ManagerReimbursementRow>();
}

type CarLabel = {
  id: number;
  year: number;
  make: string;
  model: string;
  licensePlate: string;
};

function carLabelFromAssignment(row: AssignmentRow): CarLabel | null {
  if (row.car_make === undefined || row.car_license_plate === undefined) return null;
  return {
    id: Number(row.car_id),
    year: Number(row.car_year),
    make: row.car_make,
    model: row.car_model ?? "",
    licensePlate: row.car_license_plate,
  };
}

function uniqueCars(assignments: AssignmentRow[]): CarLabel[] {
  const map = new Map<number, CarLabel>();
  for (const row of assignments) {
    const car = carLabelFromAssignment(row);
    if (car) map.set(car.id, car);
  }
  return [...map.values()].sort((a, b) => a.id - b.id);
}

export type ManagerLedgerReport = {
  manager: ReturnType<typeof managerJson>;
  month: string;
  currentMonth: string;
  open: boolean;
  ledgerReady: boolean;
  currentCars: CarLabel[];
  carChoices: { id: number; label: string; licensePlate: string }[];
  rates: { shareBps: number; effectiveFrom: string }[];
  shareMath: string;
  summary: {
    shareCents: number;
    reimbursementCents: number;
    payoutCents: number;
    owedCents: number;
    overpaidCents: number;
    endingOwedCents: number;
  };
  earningsByCar: (MonthCarEarning & {
    year: number | null;
    make: string | null;
    model: string | null;
    licensePlate: string | null;
  })[];
  earningsByTrip: {
    tripId: number;
    startDate: string;
    endDate: string | null;
    days: number;
    carId: number;
    licensePlate: string | null;
    platform: string;
    incomeCents: number;
    feeRateBps: number;
    feeCents: number;
    deliveryCents: number;
    shareBps: number;
    shareCents: number;
    deliveryShareCents: number;
  }[];
  reimbursements: ManagerReimbursementJson[];
  pendingReimbursements: ManagerReimbursementJson[];
  payouts: ManagerPayoutJson[];
  balance: ManagerMonthBalance;
  /** FE-76: month-lock lines posted in this month (already inside summary.shareCents). */
  adjustments: MonthAdjustment[];
};

export async function managerLedgerReport(
  db: PortalD1,
  manager: ManagerRow,
  rates: RateRow[],
  assignments: AssignmentRow[],
  month: string
): Promise<ManagerLedgerReport> {
  const currentMonth = currentMonthEastern();
  const [accrual, floors, tables] = await Promise.all([
    managerAccrual(db, rates, assignments, Number(manager.id)),
    listCarFloors(db),
    loadLedgerRows(db, Number(manager.id)),
  ]);
  const balances = buildManagerBalances({
    shareByMonth: accrual.months,
    reimbursements: tables.reimbursements.map((row) => reimbursementToCounted(row, floors)),
    payouts: tables.payouts.map(payoutToCounted),
    throughMonth: month,
    currentMonth,
  });
  const balance = balanceThrough(balances, month, currentMonth);
  const earnings = earningsForMonth(accrual.trips, month);
  const cars = uniqueCars(assignments);
  const byId = new Map(cars.map((car) => [car.id, car]));
  const monthRates = shareRatesCoveringMonth(rates, month);
  const inMonth = (date: string) => date.slice(0, 7) === month;
  const approved = tables.reimbursements.filter(
    (row) => row.status === "approved" && inMonth(row.date) && reimbursementCounts(reimbursementToCounted(row, floors))
  );
  const pending = tables.reimbursements.filter((row) => row.status !== "approved" && inMonth(row.date));
  const payouts = tables.payouts.filter((row) => inMonth(row.date) && payoutCounts(payoutToCounted(row)));
  return {
    manager: managerJson(manager, rates, todayEastern()),
    month,
    currentMonth,
    open: balance.open,
    ledgerReady: tables.ready,
    currentCars: assignments
      .filter((row) => row.end_date === null)
      .map(carLabelFromAssignment)
      .filter((car): car is CarLabel => car !== null),
    carChoices: cars
      .filter((car) => car.licensePlate.trim())
      .map((car) => ({
        id: car.id,
        licensePlate: car.licensePlate,
        label: `${car.year} ${car.make} ${car.model} (${car.licensePlate})`.trim(),
      })),
    rates: monthRates,
    shareMath: shareMathLine(monthRates),
    summary: {
      shareCents: balance.shareCents,
      reimbursementCents: balance.reimbursementCents,
      payoutCents: balance.payoutCents,
      owedCents: balance.owedCents,
      overpaidCents: balance.overpaidCents,
      endingOwedCents: balance.endingOwedCents,
    },
    earningsByCar: earnings.cars.map((car) => {
      const label = byId.get(car.carId);
      return {
        ...car,
        year: label ? label.year : null,
        make: label ? label.make : null,
        model: label ? label.model : null,
        licensePlate: label ? label.licensePlate : null,
      };
    }),
    earningsByTrip: earnings.trips.map((trip) => ({
      tripId: trip.tripId,
      startDate: trip.startDate,
      endDate: trip.endDate,
      days: trip.days,
      carId: trip.carId,
      licensePlate: byId.get(trip.carId)?.licensePlate ?? null,
      platform: trip.platform,
      incomeCents: trip.incomeCents,
      feeRateBps: trip.feeRateBps,
      feeCents: trip.feeCents,
      deliveryCents: trip.deliveryCents,
      shareBps: trip.shareBps,
      shareCents: trip.shareCents,
      deliveryShareCents: trip.deliveryShareCents,
    })),
    reimbursements: approved.map(reimbursementJson),
    pendingReimbursements: pending.map(reimbursementJson),
    payouts: payouts.map(payoutJson),
    balance,
    adjustments: (accrual.adjustments ?? []).filter((line) => line.month === month),
  };
}

export type PayoutDueShareItem = {
  kind: "share";
  month: string;
  amountCents: number;
  tripCount: number;
};

export type PayoutDueExpenseItem = {
  kind: "expense";
  id: number;
  date: string;
  amountCents: number;
  description: string;
  plate: string | null;
};

/**
 * What this manager is owed through the current month: accrued share, approved
 * reimbursements, payouts already recorded, and the same ending balance the admin
 * manager ledger shows for that month. Per-item paid flags are not part of this.
 */
export async function managerPayoutDue(
  db: PortalD1,
  manager: ManagerRow,
  rates: RateRow[],
  assignments: AssignmentRow[]
) {
  const currentMonth = currentMonthEastern();
  const [accrual, floors, tables] = await Promise.all([
    managerAccrual(db, rates, assignments, Number(manager.id)),
    listCarFloors(db),
    loadLedgerRows(db, Number(manager.id)),
  ]);
  const balances = buildManagerBalances({
    shareByMonth: accrual.months,
    reimbursements: tables.reimbursements.map((row) => reimbursementToCounted(row, floors)),
    payouts: tables.payouts.map(payoutToCounted),
    throughMonth: currentMonth,
    currentMonth,
  });
  const balance = balanceThrough(balances, currentMonth, currentMonth);
  const shareItems: PayoutDueShareItem[] = accrual.months
    .filter((row) => row.month <= currentMonth && row.shareCents !== 0)
    .map((row) => ({ kind: "share", month: row.month, amountCents: row.shareCents, tripCount: row.tripCount }));
  const expenseItems: PayoutDueExpenseItem[] = tables.reimbursements
    .filter((row) => reimbursementCounts(reimbursementToCounted(row, floors)))
    .map((row) => ({
      kind: "expense",
      id: Number(row.id),
      date: row.date,
      amountCents: Number(row.amount_cents),
      description: row.description,
      plate: row.plate,
    }));
  const paidSoFarCents = tables.payouts
    .filter((row) => payoutCounts(payoutToCounted(row)))
    .reduce((sum, row) => sum + Number(row.amount_cents), 0);
  return {
    month: currentMonth,
    ledgerReady: tables.ready,
    monthShareCents: balance.shareCents,
    monthReimbursementCents: balance.reimbursementCents,
    monthPayoutCents: balance.payoutCents,
    accruedShareCents: shareItems.reduce((sum, row) => sum + row.amountCents, 0),
    approvedExpenseCents: expenseItems.reduce((sum, row) => sum + row.amountCents, 0),
    paidSoFarCents,
    owedCents: balance.owedCents,
    endingOwedCents: balance.endingOwedCents,
    overpaidCents: balance.overpaidCents,
    items: [...shareItems, ...expenseItems],
  };
}

export type ManagerListMoney = {
  monthShareCents: number;
  balanceOwedCents: number;
  endingOwedCents: number;
  overpaidCents: number;
};

export function listMoneyForManager(input: {
  shareByMonth: readonly { month: string; shareCents: number }[];
  reimbursements: readonly ManagerReimbursementRow[];
  payouts: readonly ManagerPayoutRow[];
  floors: readonly CarFloor[];
  month: string;
  currentMonth: string;
}): ManagerListMoney {
  const balance = balanceThrough(
    buildManagerBalances({
      shareByMonth: input.shareByMonth,
      reimbursements: input.reimbursements.map((row) => reimbursementToCounted(row, input.floors)),
      payouts: input.payouts.map(payoutToCounted),
      throughMonth: input.month,
      currentMonth: input.currentMonth,
    }),
    input.month,
    input.currentMonth
  );
  return {
    monthShareCents: balance.shareCents,
    balanceOwedCents: balance.owedCents,
    endingOwedCents: balance.endingOwedCents,
    overpaidCents: balance.overpaidCents,
  };
}

/** Date floor for a write. A plate must already be a known car. */
export async function ledgerFloorForWrite(
  db: PortalD1,
  plate: string | null
): Promise<{ ok: true; floor: string; plate: string | null } | { ok: false; fields: FieldErrors }> {
  if (!plate) return { ok: true, floor: DEFAULT_LEDGER_START_DATE, plate: null };
  const car = await getCarByPlateKey(db, plate);
  if (!car) return { ok: false, fields: { plate: "No car has that plate." } };
  return { ok: true, floor: await carLedgerStart(db, Number(car.id)), plate: car.license_plate };
}

export function dateBeforeFloor(date: string, floor: string): FieldErrors | null {
  if (date >= floor) return null;
  return { date: beforeLedgerStartMessage(floor) };
}

export function migrationPending(): Response {
  return json(
    {
      error: "conflict",
      reason: "migration_pending",
      fields: { body: "Manager payouts are not available until the manager ledger migration is applied." },
    },
    409
  );
}
