/**
 * FE-81 "My costs": storage and owner-only routes for owner_private_costs (migration 0029).
 *
 *   GET    /api/portal/fleet/my-costs?month=YYYY-MM      Overview: the month's costs summed across all the owner's cars
 *   GET    /api/portal/cars/:id/my-costs?month=YYYY-MM   entries, the month's costs, lifetime after-costs ROI
 *   POST   /api/portal/cars/:id/my-costs                 add an entry
 *   PATCH  /api/portal/cars/:id/my-costs/:entryId        correct an entry in place (any field)
 *   DELETE /api/portal/cars/:id/my-costs/:entryId        remove an entry
 *   POST   /api/portal/cars/:id/my-costs/:entryId/change-amount  { amountCents, effectiveDate }
 *        ends a recurring entry the day before effectiveDate and starts a new one, so past months keep the old amount
 *
 * Privacy: the only identity is the session account id the handler passes in. Every query is
 * "WHERE owner_id = ? AND car_id = ?" with that id, and the car must be in the account's own owner windows
 * (ownerCarWindows), so another owner, an admin or a manager asking about someone else's car gets the same
 * 404 as a car that does not exist. No admin, manager, statement, reconcile, split, fee or report code reads
 * this table. Rows stay with the owner who entered them: after a transfer the new owner's query (their own
 * owner_id) finds none, and the old owner still reads theirs, counted only inside their window.
 * Writes (Chris 2026-12-09 6:07 AM ET):
 *   - Add and Remove only while the owner holds the car (an open window). A past owner gets 409 read_only.
 *   - Correct (PATCH) and Change amount are allowed for a past owner too, on their OWN entries only, and only
 *     for entries dated inside their own ownership periods: the entry's start date and its end date (when set)
 *     must each fall in one of this owner's windows on the car, and so must any date the correction or the
 *     amount change introduces. Otherwise 409 outside_ownership. A change amount on an open-ended past entry
 *     ends the new entry on the last day of that ownership period, so it never runs into the next owner's time.
 *   - Retired cars: the last owner has the same rights as a past owner (Correct and Change amount on their own
 *     entries inside their ownership period; no Add or Remove).
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import { inWindow, ownerCarWindow, ownerCarWindows, type OwnerCarWindow } from "./owner-car-windows";
import { getOwnerVisibleCar } from "./owner-visible-cars";
import { ownerCarById } from "./purchase-price";
import { buildCarRoi, formatLongDate, type CarRoi } from "./roi";
import { lifetimeStatementCarNet } from "./statement-store";
import { parseLedgerMonth } from "./validate";
import {
  dayBefore,
  hasOverlappingInsurance,
  INSURANCE_OVERLAP_NOTE,
  LOAN_NOTE,
  looksLikeInsurance,
  looksLikeLoanPayment,
  monthCostRange,
  occurrencesInRange,
  parseAmountChange,
  parseCostWrite,
  sumCents,
  type CostCategory,
  type CostFrequency,
  type CostOccurrence,
  type CostWrite,
  type OwnerCostEntry,
} from "./owner-costs";

type Row = {
  id: number;
  car_id: number;
  name: string;
  category: string | null;
  amount_cents: number | bigint;
  start_date: string;
  frequency: string;
  end_date: string | null;
  replaces_id: number | null;
};

const COLUMNS = "id, car_id, name, category, amount_cents, start_date, frequency, end_date, replaces_id";

export function isMissingOwnerCostsTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?owner_private_costs/i.test(message);
}

function toEntry(row: Row): OwnerCostEntry {
  return {
    id: Number(row.id),
    carId: Number(row.car_id),
    name: row.name,
    category: (row.category as CostCategory | null) ?? null,
    amountCents: Number(row.amount_cents),
    startDate: row.start_date,
    frequency: row.frequency as CostFrequency,
    endDate: row.end_date ?? null,
    replacesId: row.replaces_id === null || row.replaces_id === undefined ? null : Number(row.replaces_id),
  };
}

export async function listOwnerCosts(db: PortalD1, ownerId: number, carId: number): Promise<OwnerCostEntry[]> {
  const result = await db
    .prepare("SELECT " + COLUMNS + " FROM owner_private_costs WHERE owner_id = ? AND car_id = ? ORDER BY start_date, id")
    .bind(ownerId, carId)
    .all<Row>();
  return result.results.map(toEntry);
}

async function getOwnerCost(db: PortalD1, ownerId: number, carId: number, entryId: number): Promise<OwnerCostEntry | null> {
  const row = await db
    .prepare("SELECT " + COLUMNS + " FROM owner_private_costs WHERE id = ? AND owner_id = ? AND car_id = ?")
    .bind(entryId, ownerId, carId)
    .first<Row>();
  return row ? toEntry(row) : null;
}

function entryJson(entry: OwnerCostEntry, correctable?: (entry: OwnerCostEntry) => boolean) {
  return {
    id: entry.id,
    name: entry.name,
    category: entry.category,
    amountCents: entry.amountCents,
    startDate: entry.startDate,
    frequency: entry.frequency,
    endDate: entry.endDate,
    replacesId: entry.replacesId,
    looksLikeInsurance: looksLikeInsurance(entry),
    looksLikeLoan: looksLikeLoanPayment(entry),
    /** The owner may correct this entry or change its amount (inside one of their ownership periods). */
    correctable: correctable ? correctable(entry) : true,
  };
}

export type OwnershipWindow = { start: string; end: string | null };

/** Every ownership period this owner has on this car (current or past). */
export async function ownerWindowsOnCar(db: PortalD1, ownerId: number, carId: number): Promise<OwnerCarWindow[]> {
  return (await ownerCarWindows(db, ownerId)).filter((w) => w.carId === carId);
}

/** Is a date inside one of the owner's periods on the car? */
export function dateInOwnership(windows: readonly OwnershipWindow[], date: string): boolean {
  return windows.some((w) => inWindow(w, date));
}

/**
 * Is the entry dated inside the owner's ownership periods? The start must be inside one, and an end date must
 * be inside one too (so an entry that runs past a transfer is not editable by the old owner).
 */
export function entryInOwnership(windows: readonly OwnershipWindow[], entry: Pick<OwnerCostEntry, "startDate" | "endDate">): boolean {
  if (!dateInOwnership(windows, entry.startDate)) return false;
  return entry.endDate === null || dateInOwnership(windows, entry.endDate);
}

/** The last day of the ownership period containing date (inclusive), or null when that period is open. */
function ownershipEndFor(windows: readonly OwnershipWindow[], date: string): { found: boolean; lastDay: string | null } {
  const w = windows.find((window) => inWindow(window, date));
  if (!w) return { found: false, lastDay: null };
  return { found: true, lastDay: w.end === null ? null : dayBefore(w.end) };
}

function outsideOwnership(fields: Record<string, string>): Response {
  return json(
    {
      error: "conflict",
      reason: "outside_ownership",
      fields: {
        ...fields,
        ownership: "This cost is dated outside your ownership period for this car, so it can't be changed.",
      },
    },
    409
  );
}

export type OwnerCostEntryJson = ReturnType<typeof entryJson>;

/** The same lifetime ROI before the owner's own costs: the figure the Account page shows today. */
export function roiBeforeCostsLabel(fromDate: string): string {
  return (
    "ROI before your costs, since " +
    formatLongDate(fromDate) +
    ": lifetime net earnings (rental income, minus expenses, minus the Panamerica management fee), divided by the purchase price. Your own costs are not subtracted. Resale value is not included."
  );
}

export type OwnerCostsJson = {
  available: true;
  carId: number;
  month: string;
  today: string;
  readOnly: boolean;
  window: { start: string; end: string | null };
  windows: OwnershipWindow[];
  entries: OwnerCostEntryJson[];
  notes: { insuranceOverlap: string | null; loan: string | null };
  monthCosts: { lines: CostOccurrence[]; totalCents: number };
  lifetime: {
    fromDate: string;
    throughDate: string;
    statementNetCents: number;
    costCents: number;
    netAfterCostsCents: number;
    purchasePriceCents: number | null;
    roiBeforeCosts: CarRoi | null;
    roiAfterCosts: CarRoi | null;
  };
};

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/** Lifetime ROI label for the after-costs figure (the owner's own view, not the statement). */
export function roiAfterCostsLabel(fromDate: string): string {
  return (
    "ROI after your costs, since " +
    formatLongDate(fromDate) +
    ": lifetime net earnings (rental income, minus expenses, minus the Panamerica management fee) minus the costs you entered under My costs, divided by the purchase price. Only you see this figure. Resale value is not included."
  );
}

export async function ownerCostsSummary(
  db: PortalD1,
  ownerDb: PortalD1,
  ownerId: number,
  carId: number,
  window: OwnerCarWindow,
  month: string,
  today: string
): Promise<OwnerCostsJson> {
  const entries = await listOwnerCosts(db, ownerId, carId);
  const windowsOnCar = await ownerWindowsOnCar(db, ownerId, carId);
  const windows = windowsOnCar.map((w) => ({ start: w.start, end: w.end }));
  const monthRange = monthCostRange(month, today, window);
  const monthLines = monthRange ? occurrencesInRange(entries, monthRange.from, monthRange.to) : [];

  const car = await getOwnerVisibleCar(ownerDb, carId, ownerId);
  const net = car ? await lifetimeStatementCarNet(ownerDb, car, today.slice(0, 7)) : { lifetimeNetCents: 0, ledgerStartDate: window.start };
  const fromDate = net.ledgerStartDate > window.start ? net.ledgerStartDate : window.start;
  let throughDate = today;
  if (window.end !== null && dayBefore(window.end) < throughDate) throughDate = dayBefore(window.end);
  const costCents = fromDate <= throughDate ? sumCents(occurrencesInRange(entries, fromDate, throughDate)) : 0;
  const netAfter = net.lifetimeNetCents - costCents;
  const ownerCar = await ownerCarById(ownerDb, carId, ownerId);
  const price = ownerCar?.purchasePriceCents ?? null;
  const roi = price && price > 0 ? { ...buildCarRoi(netAfter, price, fromDate), label: roiAfterCostsLabel(fromDate) } : null;
  const roiBefore = price && price > 0 ? { ...buildCarRoi(net.lifetimeNetCents, price, fromDate), label: roiBeforeCostsLabel(fromDate) } : null;

  return {
    available: true,
    carId,
    month,
    today,
    readOnly: window.readOnly,
    window: { start: window.start, end: window.end },
    /** Every ownership period this owner has on this car. */
    windows,
    entries: entries.map((entry) =>
      entryJson(entry, (e) => !window.readOnly || entryInOwnership(windowsOnCar, e))
    ),
    notes: {
      insuranceOverlap: hasOverlappingInsurance(entries) ? INSURANCE_OVERLAP_NOTE : null,
      loan: entries.some(looksLikeLoanPayment) ? LOAN_NOTE : null,
    },
    monthCosts: { lines: monthLines, totalCents: sumCents(monthLines) },
    lifetime: {
      fromDate,
      throughDate,
      statementNetCents: net.lifetimeNetCents,
      costCents,
      netAfterCostsCents: netAfter,
      purchasePriceCents: price,
      roiBeforeCosts: roiBefore,
      roiAfterCosts: roi,
    },
  };
}

/**
 * Overview "Your costs" (Chris GO 2026-12-15): the owner's own costs for one month, summed across ALL their
 * cars. Same rules as the car page's My costs panel (occurrencesInRange inside monthCostRange, which clamps
 * to the month, the owner's window on the car and today), applied once per ownership window so a car the
 * owner held twice counts each period once. Owner-scoped by owner_id like everything else in this file.
 * It is a separate read: the Overview analytics, statements, payouts, fees and manager pay never see it.
 */
export type OwnerYourCostsJson = {
  available: true;
  month: string;
  totalCents: number;
  cars: { carId: number; totalCents: number }[];
};

export async function ownerYourCostsForMonth(db: PortalD1, ownerId: number, month: string, today: string): Promise<OwnerYourCostsJson> {
  const windows = await ownerCarWindows(db, ownerId);
  const rows = (
    await db
      .prepare("SELECT " + COLUMNS + " FROM owner_private_costs WHERE owner_id = ? ORDER BY car_id, start_date, id")
      .bind(ownerId)
      .all<Row>()
  ).results.map(toEntry);
  const perCar = new Map<number, number>();
  for (const window of windows) {
    const range = monthCostRange(month, today, window);
    if (!range) continue;
    const entries = rows.filter((entry) => entry.carId === window.carId);
    const cents = sumCents(occurrencesInRange(entries, range.from, range.to));
    perCar.set(window.carId, (perCar.get(window.carId) ?? 0) + cents);
  }
  const cars = [...perCar.entries()].sort((a, b) => a[0] - b[0]).map(([carId, totalCents]) => ({ carId, totalCents }));
  return { available: true, month, totalCents: cars.reduce((t, c) => t + c.totalCents, 0), cars };
}

function constraintResponse(error: unknown): Response | null {
  const message = error instanceof Error ? error.message : String(error);
  if (/CHECK constraint failed/i.test(message)) return validationError({ body: "That cost entry is not valid." });
  return null;
}

function insertCost(db: PortalD1, ownerId: number, carId: number, value: CostWrite, replacesId: number | null = null) {
  return db
    .prepare(
      "INSERT INTO owner_private_costs (owner_id, car_id, name, category, amount_cents, start_date, frequency, end_date, replaces_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(ownerId, carId, value.name, value.category, value.amountCents, value.startDate, value.frequency, value.endDate, replacesId);
}

export type OwnerCostsDeps = { today?: string };

/**
 * Owner "My costs" routes, or null when the path is not one of them. db is the plain binding (the table
 * reads are already owner-scoped by owner_id); ownerDb is the owner-view binding for the statement net.
 */
export async function routeOwnerCosts(
  request: Request,
  db: PortalD1,
  ownerDb: PortalD1,
  path: string,
  method: string,
  ownerId: number,
  deps: OwnerCostsDeps = {}
): Promise<Response | null> {
  if (path === "/api/portal/fleet/my-costs") {
    if (method !== "GET") return notFound();
    const parsedMonth = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
    if (!parsedMonth.ok) return validationError(parsedMonth.fields);
    const todayNow = deps.today ?? todayEastern();
    try {
      return json(await ownerYourCostsForMonth(db, ownerId, parsedMonth.value ?? todayNow.slice(0, 7), todayNow));
    } catch (error) {
      if (isMissingOwnerCostsTable(error)) return json({ available: false });
      throw error;
    }
  }

  const match = path.match(/^\/api\/portal\/cars\/([^/]+)\/my-costs(?:\/([^/]+)(\/change-amount)?)?$/);
  if (!match) return null;
  const carId = parsePathId(match[1]);
  const entryId = match[2] === undefined ? null : parsePathId(match[2]);
  if (carId === null || (match[2] !== undefined && entryId === null)) return notFound();

  // The car must be in this account's own owner windows. Anyone else (another owner, an admin or a manager
  // without an owner window on this car) gets the same 404 as a missing car.
  const window = await ownerCarWindow(db, ownerId, carId);
  if (!window) return notFound();
  const today = deps.today ?? todayEastern();

  try {
    if (entryId === null) {
      if (method === "GET") {
        const parsed = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
        if (!parsed.ok) return validationError(parsed.fields);
        const month = parsed.value ?? today.slice(0, 7);
        return json(await ownerCostsSummary(db, ownerDb, ownerId, carId, window, month, today));
      }
      if (method === "POST") {
        if (window.readOnly) return json({ error: "conflict", reason: "read_only" }, 409);
        const body = await readJson(request);
        if (!body.ok) return body.response;
        const parsed = parseCostWrite(body.value);
        if (!parsed.ok) return validationError(parsed.fields);
        const result = await insertCost(db, ownerId, carId, parsed.value).run();
        const row = await getOwnerCost(db, ownerId, carId, Number(result.meta.last_row_id));
        if (!row) return json({ error: "server_error" }, 500);
        return json({ entry: entryJson(row) }, 201);
      }
      return notFound();
    }

    const existing = await getOwnerCost(db, ownerId, carId, entryId as number);
    if (!existing) return notFound();
    const id = existing.id;

    // Past owners, and the last owner of a retired car (Chris 2026-12-09 7:36 AM ET), may correct or change the
    // amount of their own entries inside their ownership periods. Add and Remove stay closed for them.
    const windowsOnCar = await ownerWindowsOnCar(db, ownerId, carId);
    const canEditPast = entryInOwnership(windowsOnCar, existing);

    if (match[3]) {
      if (method !== "POST") return notFound();
      if (window.readOnly && !canEditPast) return outsideOwnership({});
      if (existing.frequency === "once") {
        return validationError({ effectiveDate: "A one-time cost has no later amount. Correct the entry instead." });
      }
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseAmountChange(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const { amountCents, effectiveDate } = parsed.value;
      if (window.readOnly) {
        // A past owner: the new amount must start inside their own period, and an open-ended entry stops
        // on the last day of that period.
        const period = ownershipEndFor(windowsOnCar, effectiveDate);
        if (!period.found) return outsideOwnership({ effectiveDate: "That date is outside your ownership period for this car." });
      }
      if (effectiveDate <= existing.startDate) {
        return validationError({
          effectiveDate: "The new amount must start after this entry's start date. To fix the original amount, correct the entry instead.",
        });
      }
      if (existing.endDate !== null && effectiveDate > existing.endDate) {
        return validationError({ effectiveDate: "This entry already ended before that date." });
      }
      let nextEnd = existing.endDate;
      if (window.readOnly && nextEnd === null) {
        nextEnd = ownershipEndFor(windowsOnCar, effectiveDate).lastDay;
      }
      const next: CostWrite = {
        name: existing.name,
        category: existing.category,
        amountCents,
        startDate: effectiveDate,
        frequency: existing.frequency,
        endDate: nextEnd,
      };
      const end = db
        .prepare(
          "UPDATE owner_private_costs SET end_date = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND owner_id = ? AND car_id = ?"
        )
        .bind(dayBefore(effectiveDate), id, ownerId, carId);
      const add = insertCost(db, ownerId, carId, next, id);
      if (db.batch) await db.batch([end, add]);
      else {
        await end.run();
        await add.run();
      }
      const entries = await listOwnerCosts(db, ownerId, carId);
      const created = entries.filter((e) => e.replacesId === id).sort((a, b) => b.id - a.id)[0];
      const ended = entries.find((e) => e.id === id);
      if (!created || !ended) return json({ error: "server_error" }, 500);
      return json({ ended: entryJson(ended), entry: entryJson(created) }, 201);
    }

    if (method === "PATCH") {
      if (window.readOnly && !canEditPast) return outsideOwnership({});
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const raw = body.value && typeof body.value === "object" && !Array.isArray(body.value) ? (body.value as Record<string, unknown>) : null;
      if (!raw) return validationError({ body: "Send the corrected entry." });
      const merged = {
        name: "name" in raw ? raw.name : existing.name,
        category: "category" in raw ? raw.category : existing.category,
        amountCents: "amountCents" in raw ? raw.amountCents : existing.amountCents,
        startDate: "startDate" in raw ? raw.startDate : existing.startDate,
        frequency: "frequency" in raw ? raw.frequency : existing.frequency,
        endDate: "endDate" in raw ? raw.endDate : existing.endDate,
      };
      if (window.readOnly) {
        // Check the ownership period before date-order validation, so a date outside it gets the ownership answer.
        const startRaw = typeof merged.startDate === "string" ? merged.startDate : existing.startDate;
        const endRaw = merged.endDate === undefined ? existing.endDate : merged.endDate;
        const endText = typeof endRaw === "string" && endRaw !== "" ? endRaw : null;
        if (!dateInOwnership(windowsOnCar, startRaw) || (endText !== null && !dateInOwnership(windowsOnCar, endText))) {
          return outsideOwnership({ startDate: "Keep the dates inside your ownership period for this car." });
        }
      }
      const parsed = parseCostWrite(merged);
      if (!parsed.ok) return validationError(parsed.fields);
      const v = parsed.value;
      if (window.readOnly && !entryInOwnership(windowsOnCar, v)) {
        return outsideOwnership({ startDate: "Keep the dates inside your ownership period for this car." });
      }
      await db
        .prepare(
          "UPDATE owner_private_costs SET name = ?, category = ?, amount_cents = ?, start_date = ?, frequency = ?, end_date = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND owner_id = ? AND car_id = ?"
        )
        .bind(v.name, v.category, v.amountCents, v.startDate, v.frequency, v.endDate, id, ownerId, carId)
        .run();
      const row = await getOwnerCost(db, ownerId, carId, id);
      if (!row) return notFound();
      return json({ entry: entryJson(row) });
    }

    if (method === "DELETE") {
      if (window.readOnly) return json({ error: "conflict", reason: "read_only" }, 409);
      await db.prepare("DELETE FROM owner_private_costs WHERE id = ? AND owner_id = ? AND car_id = ?").bind(id, ownerId, carId).run();
      return json({ ok: true });
    }
    return notFound();
  } catch (error) {
    if (isMissingOwnerCostsTable(error)) {
      return method === "GET" ? json({ available: false }) : json({ error: "conflict", reason: "migration_pending" }, 409);
    }
    const denied = constraintResponse(error);
    if (denied) return denied;
    throw error;
  }
}
