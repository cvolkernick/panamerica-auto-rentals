/**
 * FE-81 "My costs": owner-entered private car costs. Pure math, validation and hints only; storage and
 * routes are in owner-costs-store.ts.
 *
 * These numbers are the owner's own. They never feed the statement, payouts, splits, fees, reconcile or
 * any admin or manager figure. They only produce a separate "Net after your costs" line next to the
 * owner's existing net, which stays exactly as it was.
 *
 * Counting rules:
 *   - once:    counts on its start date.
 *   - monthly: counts on the start date's day of every month from the start (the last day of a shorter
 *              month when the day does not exist there).
 *   - yearly:  counts on the start date's anniversary every year (Feb 28 in a non-leap year for Feb 29).
 *   Recurring entries count through end_date (inclusive) or, with no end date, through today.
 */

export const COST_FREQUENCIES = ["once", "monthly", "yearly"] as const;
export type CostFrequency = (typeof COST_FREQUENCIES)[number];
export const COST_CATEGORIES = ["insurance", "loan", "other"] as const;
export type CostCategory = (typeof COST_CATEGORIES)[number];

export const COST_NAME_MAX = 80;
export const COST_AMOUNT_MAX_CENTS = 100_000_000;

export type OwnerCostEntry = {
  id: number;
  carId: number;
  name: string;
  category: CostCategory | null;
  amountCents: number;
  startDate: string;
  frequency: CostFrequency;
  /** Inclusive last day it counts. null = through today. Always null for once. */
  endDate: string | null;
  /** The entry this one replaced after an amount change, if any. */
  replacesId: number | null;
};

export type CostOccurrence = { entryId: number; name: string; date: string; amountCents: number };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function iso(year: number, month1: number, day: number): string {
  return year + "-" + String(month1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

/** The day before a YYYY-MM-DD date. */
export function dayBefore(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  return prev.toISOString().slice(0, 10);
}

/** Every date the entry counts on inside [from, to] (both inclusive). */
export function occurrenceDates(entry: Pick<OwnerCostEntry, "startDate" | "frequency" | "endDate">, from: string, to: string): string[] {
  const last = entry.frequency === "once" ? entry.startDate : entry.endDate && entry.endDate < to ? entry.endDate : to;
  const lo = entry.startDate > from ? entry.startDate : from;
  if (lo > last) return [];
  if (entry.frequency === "once") return entry.startDate >= from && entry.startDate <= to ? [entry.startDate] : [];
  const [sy, sm, sd] = entry.startDate.split("-").map(Number);
  const out: string[] = [];
  if (entry.frequency === "monthly") {
    let y = sy;
    let m = sm;
    for (let guard = 0; guard < 2400; guard += 1) {
      const date = iso(y, m, Math.min(sd, daysInMonth(y, m)));
      if (date > last) break;
      if (date >= lo) out.push(date);
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return out;
  }
  for (let y = sy; y <= sy + 200; y += 1) {
    const date = iso(y, sm, Math.min(sd, daysInMonth(y, sm)));
    if (date > last) break;
    if (date >= lo) out.push(date);
  }
  return out;
}

/** Every occurrence of every entry inside [from, to], sorted by date then entry id. */
export function occurrencesInRange(entries: readonly OwnerCostEntry[], from: string, to: string): CostOccurrence[] {
  if (from > to) return [];
  const rows: CostOccurrence[] = [];
  for (const entry of entries) {
    for (const date of occurrenceDates(entry, from, to)) {
      rows.push({ entryId: entry.id, name: entry.name, date, amountCents: entry.amountCents });
    }
  }
  return rows.sort((a, b) => (a.date === b.date ? a.entryId - b.entryId : a.date < b.date ? -1 : 1));
}

export function sumCents(rows: readonly { amountCents: number }[]): number {
  return rows.reduce((total, row) => total + row.amountCents, 0);
}

/**
 * The dates an owner's costs count over for one month: inside the month, inside the owner's window on the
 * car (start inclusive, end exclusive), and not after today. null when nothing in the month can count.
 */
export function monthCostRange(
  month: string,
  today: string,
  window: { start: string; end: string | null }
): { from: string; to: string } | null {
  const [y, m] = month.split("-").map(Number);
  let from = month + "-01";
  let to = iso(y, m, daysInMonth(y, m));
  if (window.start > from) from = window.start;
  if (window.end !== null) {
    const lastDay = dayBefore(window.end);
    if (lastDay < to) to = lastDay;
  }
  if (today < to) to = today;
  return from <= to ? { from, to } : null;
}

/** Owner net minus the owner's own costs. The owner net itself is never changed. */
export function netAfterCostsCents(ownerNetCents: number, costCents: number): number {
  return ownerNetCents - costCents;
}

// ---------- hints (informational only: they never block a save or change a number) ----------

const INSURANCE_RE = /insur|policy|coverage/i;
const LOAN_RE = /\bloan\b|car payment|auto payment|vehicle payment|financ|\blien\b|\bnote payment\b/i;

export function looksLikeInsurance(entry: Pick<OwnerCostEntry, "name" | "category">): boolean {
  return entry.category === "insurance" || INSURANCE_RE.test(entry.name);
}

export function looksLikeLoanPayment(entry: Pick<OwnerCostEntry, "name" | "category">): boolean {
  return entry.category === "loan" || LOAN_RE.test(entry.name);
}

/** The days an entry is active: a one-time entry is its one day; a recurring one runs to its end (or open). */
function activeSpan(entry: Pick<OwnerCostEntry, "startDate" | "frequency" | "endDate">): { start: string; end: string } {
  if (entry.frequency === "once") return { start: entry.startDate, end: entry.startDate };
  return { start: entry.startDate, end: entry.endDate ?? "9999-12-31" };
}

/**
 * True when two or more of the owner's own insurance-looking entries on one car are active over
 * overlapping periods. A changed amount (old entry ended the day before the new one starts) never overlaps.
 */
export function hasOverlappingInsurance(entries: readonly OwnerCostEntry[]): boolean {
  const spans = entries.filter(looksLikeInsurance).map(activeSpan);
  for (let i = 0; i < spans.length; i += 1) {
    for (let j = i + 1; j < spans.length; j += 1) {
      if (spans[i].start <= spans[j].end && spans[j].start <= spans[i].end) return true;
    }
  }
  return false;
}

export const LOAN_NOTE =
  "Part of a loan payment is principal, which builds equity in the car. Counting the whole payment as a cost can make ROI look lower than the true economics.";

export const INSURANCE_OVERLAP_NOTE =
  "You have more than one insurance cost on this car. You may want to check whether you're double covered.";

// ---------- validation ----------

export type CostWrite = {
  name: string;
  category: CostCategory | null;
  amountCents: number;
  startDate: string;
  frequency: CostFrequency;
  endDate: string | null;
};

type Parsed<T> = { ok: true; value: T } | { ok: false; fields: Record<string, string> };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseName(raw: unknown, fields: Record<string, string>): string | null {
  if (typeof raw !== "string") {
    fields.name = "Enter a name, like GPS tracker.";
    return null;
  }
  const name = raw.trim().replace(/\s+/g, " ");
  if (!name || name.length > COST_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    fields.name = "Enter a name of 1 to " + COST_NAME_MAX + " characters.";
    return null;
  }
  return name;
}

function parseAmount(raw: unknown, fields: Record<string, string>): number | null {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0 || raw > COST_AMOUNT_MAX_CENTS) {
    fields.amountCents = "Enter an amount greater than zero, in cents.";
    return null;
  }
  return raw;
}

function parseCategory(raw: unknown, fields: Record<string, string>): CostCategory | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string" && (COST_CATEGORIES as readonly string[]).includes(raw)) return raw as CostCategory;
  fields.category = "Pick insurance, loan or other, or leave it blank.";
  return null;
}

function finishDates(value: CostWrite, fields: Record<string, string>): void {
  if (value.frequency === "once") value.endDate = null;
  if (value.endDate !== null && value.endDate < value.startDate) fields.endDate = "The end date can't be before the start date.";
}

/** Full entry (create, or "correct this entry"). */
export function parseCostWrite(body: unknown): Parsed<CostWrite> {
  const input = record(body);
  if (!input) return { ok: false, fields: { body: "Send a cost entry." } };
  const fields: Record<string, string> = {};
  const name = parseName(input.name, fields);
  const category = parseCategory(input.category, fields);
  const amountCents = parseAmount(input.amountCents, fields);
  if (!isIsoDate(input.startDate)) fields.startDate = "Enter a start date (YYYY-MM-DD).";
  if (typeof input.frequency !== "string" || !(COST_FREQUENCIES as readonly string[]).includes(input.frequency)) {
    fields.frequency = "Pick one-time, monthly or yearly.";
  }
  const endRaw = input.endDate;
  if (endRaw !== undefined && endRaw !== null && endRaw !== "" && !isIsoDate(endRaw)) fields.endDate = "Enter an end date (YYYY-MM-DD) or leave it blank.";
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  const value: CostWrite = {
    name: name as string,
    category,
    amountCents: amountCents as number,
    startDate: input.startDate as string,
    frequency: input.frequency as CostFrequency,
    endDate: endRaw === undefined || endRaw === null || endRaw === "" ? null : (endRaw as string),
  };
  finishDates(value, fields);
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, value };
}

/** Change a recurring amount from a date: { amountCents, effectiveDate }. */
export function parseAmountChange(body: unknown): Parsed<{ amountCents: number; effectiveDate: string }> {
  const input = record(body);
  if (!input) return { ok: false, fields: { body: "Send the new amount and the date it starts." } };
  const fields: Record<string, string> = {};
  const amountCents = parseAmount(input.amountCents, fields);
  if (!isIsoDate(input.effectiveDate)) fields.effectiveDate = "Enter the date the new amount starts (YYYY-MM-DD).";
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, value: { amountCents: amountCents as number, effectiveDate: input.effectiveDate as string } };
}
