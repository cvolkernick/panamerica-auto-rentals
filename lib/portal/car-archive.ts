/**
 * Car history slice B: reproducible closed-period statements and per-party archives.
 *
 * Admin (full):
 *   GET /api/portal/admin/cars/:id/history               segments + closing-snapshot index (sha256 verified)
 *   GET /api/portal/admin/cars/:id/snapshots/:sid        the frozen statement, sha256 check, and drift
 *                                                        (live recompute minus frozen; always 0 while the
 *                                                        0022 freeze triggers hold)
 *   GET /api/portal/admin/cars/:id/archive?format=json|csv   every row of the car, all segments and snapshots,
 *                                                        and the receipt manifest
 * Owner (current or past, own window only, owner allowlists from owner-redact.ts):
 *   GET /api/portal/cars/:id/archive?format=json|csv
 * Manager (own windows only): GET /api/portal/manager/cars/:id/archive?format=json|csv (manager-view.ts)
 *
 * Receipts are never copied into an archive. Each receipt is listed with its link, /api/portal/files/:id,
 * which serves the bytes from wherever the file lives (R2, or Drive after the nightly R2-to-Drive archive,
 * migration 0019) under the same who-may-open rule (receipts.ts). Nothing here writes.
 */
import { getCarById, type CarRow } from "./db";
import type { PortalD1 } from "./d1";
import { carHistory, isMissingHistoryTable } from "./car-history";
import { json, validationError } from "./http";
import { currentMonthEastern, monthBounds } from "./ledger";
import { ownerViewDb } from "./ledger-start";
import { buildManagerAccrual, listRates, tripsForCars } from "./managers";
import { carMoneyReport } from "./money-store";
import { ownerCarWindow } from "./owner-car-windows";
import { ownerReportView, ownerStatementView } from "./owner-redact";
import { getOwnerVisibleCar } from "./owner-visible-cars";
import { carStatement, carStatementTotals } from "./statement-store";

export type SnapshotRow = {
  id: number;
  car_id: number;
  history_id: number;
  role: "owner" | "manager";
  party_id: number;
  window_start: string;
  window_end: string;
  closed_through_month: string;
  car_net_cents: number;
  pool_balance_cents: number;
  income_cents: number;
  expense_cents: number;
  fee_cents: number;
  payouts_cents: number;
  statement_json: string;
  content_sha256: string;
  reason: string | null;
  created_by: number;
  created_at: string;
};

type FrozenMonth = {
  month: string;
  incomeCents: number;
  expenseCents: number;
  managementFeeCents: number;
  closingBalanceCents: number;
};

const MAX_ARCHIVE_MONTHS = 120;

export async function sha256Text(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** True when the stored statement JSON still hashes to the sha256 written at close. */
export async function snapshotVerified(row: Pick<SnapshotRow, "statement_json" | "content_sha256">): Promise<boolean> {
  return (await sha256Text(row.statement_json)) === row.content_sha256;
}

/** The car's closing snapshots, oldest first; null before migration 0022. */
export async function listCarSnapshots(db: PortalD1, carId: number): Promise<SnapshotRow[] | null> {
  try {
    return (
      await db
        .prepare(`SELECT * FROM car_closing_snapshots WHERE car_id = ? ORDER BY window_end, id`)
        .bind(carId)
        .all<SnapshotRow>()
    ).results;
  } catch (error) {
    if (isMissingHistoryTable(error) || /no such table:?\s*(main\.)?car_closing_snapshots/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

function parseStatement(row: SnapshotRow): Record<string, unknown> | null {
  try {
    const value = JSON.parse(row.statement_json) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function snapshotIndexJson(row: SnapshotRow, verified: boolean) {
  return {
    id: Number(row.id),
    historyId: Number(row.history_id),
    role: row.role,
    partyId: Number(row.party_id),
    windowStart: row.window_start,
    windowEnd: row.window_end,
    closedThroughMonth: row.closed_through_month,
    carNetCents: Number(row.car_net_cents),
    poolBalanceCents: Number(row.pool_balance_cents),
    incomeCents: Number(row.income_cents),
    expenseCents: Number(row.expense_cents),
    feeCents: Number(row.fee_cents),
    payoutsCents: Number(row.payouts_cents),
    sha256: row.content_sha256,
    sha256Verified: verified,
    reason: row.reason,
    createdBy: Number(row.created_by),
    createdAt: row.created_at,
  };
}

function frozenMonths(statement: Record<string, unknown> | null): FrozenMonth[] {
  const months = statement?.months;
  if (!Array.isArray(months)) return [];
  return months.map((m) => {
    const row = m as Record<string, unknown>;
    return {
      month: String(row.month),
      incomeCents: Number(row.incomeCents),
      expenseCents: Number(row.expenseCents),
      managementFeeCents: Number(row.managementFeeCents),
      closingBalanceCents: Number(row.closingBalanceCents),
    };
  });
}

const DRIFT_KEYS = ["incomeCents", "expenseCents", "managementFeeCents", "closingBalanceCents"] as const;

/**
 * Live recompute minus frozen figures for one snapshot. Owner: the car statement through the closed month,
 * read through that owner's window. Manager: the share on this car inside the closed window.
 */
export async function snapshotDrift(db: PortalD1, car: CarRow, row: SnapshotRow) {
  const statement = parseStatement(row);
  if (row.role === "owner") {
    const live = await carStatementTotals(ownerViewDb(db, Number(row.party_id)), car, row.closed_through_month, currentMonthEastern());
    const frozen = frozenMonths(statement);
    const byMonth = new Map(live.months.map((m) => [m.month, m]));
    const months = [];
    const seen = new Set<string>();
    for (const f of frozen) {
      seen.add(f.month);
      const l = byMonth.get(f.month);
      const diff = Object.fromEntries(DRIFT_KEYS.map((k) => [k, (l ? Number(l[k]) : 0) - f[k]])) as Record<(typeof DRIFT_KEYS)[number], number>;
      if (DRIFT_KEYS.some((k) => diff[k] !== 0)) months.push({ month: f.month, ...diff });
    }
    for (const l of live.months) {
      if (seen.has(l.month)) continue;
      const diff = Object.fromEntries(DRIFT_KEYS.map((k) => [k, Number(l[k])])) as Record<(typeof DRIFT_KEYS)[number], number>;
      if (DRIFT_KEYS.some((k) => diff[k] !== 0)) months.push({ month: l.month, ...diff });
    }
    const totals = {
      incomeCents: live.incomeCents - Number(row.income_cents),
      expenseCents: live.expenseCents - Number(row.expense_cents),
      feeCents: live.feeCents - Number(row.fee_cents),
      netCents: live.netCents - Number(row.car_net_cents),
    };
    return { zero: months.length === 0 && Object.values(totals).every((v) => v === 0), totals, months };
  }
  const rates = await listRates(db, Number(row.party_id));
  const window = { id: 0, car_id: Number(car.id), start_date: row.window_start, end_date: row.window_end };
  const accrual = buildManagerAccrual({ rates, assignments: [window], tripsByCar: await tripsForCars(db, [Number(car.id)]) });
  const trips = accrual.trips.filter((t) => t.startDate < row.window_end && t.startDate.slice(0, 7) <= row.closed_through_month);
  const totals = {
    incomeCents: trips.reduce((s, t) => s + t.incomeCents, 0) - Number(row.income_cents),
    feeCents: trips.reduce((s, t) => s + t.feeCents, 0) - Number(row.fee_cents),
    shareCents: trips.reduce((s, t) => s + t.shareCents, 0) - Number(row.car_net_cents),
  };
  return { zero: Object.values(totals).every((v) => v === 0), totals, months: [] };
}

// ---------------------------------------------------------------------------------------------- CSV

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "object" ? JSON.stringify(value) : String(value);
  // Spreadsheet formula injection: a text cell must not start with = + - @ tab or CR.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One table: a `record` column, then the union of the rows' keys in first-seen order. */
export function recordsToCsv(rows: { record: string; [key: string]: unknown }[]): string {
  const header: string[] = ["record"];
  for (const row of rows) for (const key of Object.keys(row)) if (!header.includes(key)) header.push(key);
  const lines = [header.join(",")];
  for (const row of rows) lines.push(header.map((key) => csvCell(row[key])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

export function archiveResponse(format: "json" | "csv", name: string, data: unknown, csvRows: () => { record: string; [key: string]: unknown }[]): Response {
  if (format === "csv") {
    return new Response(recordsToCsv(csvRows()), {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${name}.csv"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
  return json(data, 200, { "content-disposition": `attachment; filename="${name}.json"`, "cache-control": "private, no-store" });
}

export function parseArchiveFormat(request: Request): "json" | "csv" | null {
  const raw = new URL(request.url).searchParams.get("format") ?? "json";
  return raw === "json" || raw === "csv" ? raw : null;
}

export function receiptUrl(fileId: number): string {
  return `/api/portal/files/${fileId}`;
}

/** Months from `start` (YYYY-MM-DD) through the month before the exclusive `end`, or through `current`. */
export function windowMonthList(start: string, end: string | null, current: string): string[] {
  let last = current;
  if (end) {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    const endMonth = d.toISOString().slice(0, 7);
    if (endMonth < last) last = endMonth;
  }
  const months: string[] = [];
  let [y, m] = start.slice(0, 7).split("-").map(Number);
  while (months.length < MAX_ARCHIVE_MONTHS) {
    const month = `${y}-${String(m).padStart(2, "0")}`;
    if (month > last) break;
    months.push(month);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

// ------------------------------------------------------------------------------------------ owner

/**
 * GET /api/portal/cars/:id/archive for the signed-in owner (current or past). `db` is the owner-view binding,
 * so every statement and report is capped to the owner's window; every payload goes through the owner
 * allowlists. Closing snapshots: only this owner's, figures limited to what the owner statement shows.
 */
export async function ownerCarArchive(request: Request, db: PortalD1, carId: number, ownerId: number): Promise<Response> {
  const format = parseArchiveFormat(request);
  if (!format) return validationError({ format: "Use json or csv." });
  const car = await getOwnerVisibleCar(db, carId, ownerId);
  if (!car) return json({ error: "not_found" }, 404);
  const window = await ownerCarWindow(db, ownerId, carId);
  if (!window) return json({ error: "not_found" }, 404);
  const current = currentMonthEastern();

  const own = ((await listCarSnapshots(db, carId)) ?? []).filter(
    (row) =>
      row.role === "owner" &&
      Number(row.party_id) === ownerId &&
      // Only snapshots inside this owner's window (a later window of the same owner is separate).
      row.window_start >= window.start &&
      (window.end === null || row.window_end <= window.end)
  );
  const snapshots = await Promise.all(own.map(async (row) => {
    const statement = parseStatement(row);
    return {
      id: Number(row.id),
      windowStart: row.window_start,
      windowEnd: row.window_end,
      closedThroughMonth: row.closed_through_month,
      sha256: row.content_sha256,
      sha256Verified: await snapshotVerified(row),
      months: frozenMonths(statement),
      totals: {
        incomeCents: Number(row.income_cents),
        expenseCents: Number(row.expense_cents),
        managementFeeCents: Number(row.fee_cents),
        netCents: Number(row.car_net_cents),
      },
    };
  }));
  const frozenByMonth = new Map<string, { snapshotId: number; month: FrozenMonth }>();
  for (const snap of snapshots) for (const m of snap.months) frozenByMonth.set(m.month, { snapshotId: snap.id, month: m });

  const months: Awaited<ReturnType<typeof ownerArchiveMonth>>[] = [];
  for (const month of windowMonthList(window.start, window.end, current)) {
    months.push(await ownerArchiveMonth(db, car, month, current, frozenByMonth.get(month)));
  }

  const receipts = new Map<number, { id: number; name: string; type: string; sizeBytes: number; url: string }>();
  for (const m of months) {
    for (const e of m.report.expenses) {
      const receipt = (e as { receipt?: { id: number; name: string; type: string; sizeBytes: number } | null }).receipt;
      if (receipt) receipts.set(receipt.id, { ...receipt, url: receiptUrl(receipt.id) });
    }
  }
  const data = {
    kind: "owner_car_archive",
    generatedAt: new Date().toISOString(),
    car: ownerStatementCar(car),
    window: { start: window.start, end: window.end, readOnly: window.readOnly },
    snapshots,
    months,
    receipts: [...receipts.values()],
  };
  return archiveResponse(format, `car-${carId}-owner-archive`, data, () => {
    const rows: { record: string; [key: string]: unknown }[] = [];
    for (const m of months) {
      const s = m.statement.statement;
      rows.push({
        record: "month",
        month: m.month,
        openingBalanceCents: s.openingBalanceCents,
        incomeCents: s.incomeCents,
        expenseCents: s.expenseCents,
        managementFeeCents: s.managementFeeCents,
        closingBalanceCents: s.closingBalanceCents,
        open: s.open,
        frozenSnapshotId: m.frozen ? m.frozen.snapshotId : null,
        matchesFrozen: m.frozen ? m.frozen.matchesLive : null,
      });
      for (const t of s.trips) rows.push({ record: "trip", month: m.month, ...t });
      for (const e of m.report.expenses) {
        const { receipt, ...rest } = e as typeof e & { receipt?: { id: number } | null };
        rows.push({ record: "expense", month: m.month, ...rest, receiptUrl: receipt ? receiptUrl(receipt.id) : null });
      }
    }
    for (const snap of snapshots) {
      rows.push({
        record: "snapshot",
        id: snap.id,
        windowStart: snap.windowStart,
        windowEnd: snap.windowEnd,
        closedThroughMonth: snap.closedThroughMonth,
        sha256: snap.sha256,
        sha256Verified: snap.sha256Verified,
        ...snap.totals,
      });
    }
    for (const r of receipts.values()) rows.push({ record: "receipt", ...r });
    return rows;
  });
}

async function ownerArchiveMonth(
  db: PortalD1,
  car: CarRow,
  month: string,
  current: string,
  frozen: { snapshotId: number; month: FrozenMonth } | undefined
) {
  const [statement, report] = await Promise.all([
    carStatement(db, car, month, current),
    carMoneyReport(db, Number(car.id), month, monthBounds(month)),
  ]);
  const ownerStatement = ownerStatementView(statement);
  return {
    month,
    statement: ownerStatement,
    report: ownerReportView(report),
    frozen: frozen
      ? {
          snapshotId: frozen.snapshotId,
          ...frozen.month,
          matchesLive: DRIFT_KEYS.every((k) => Number(ownerStatement.statement[k]) === frozen.month[k]),
        }
      : null,
  };
}

function ownerStatementCar(car: CarRow) {
  return { id: Number(car.id), year: Number(car.year), make: car.make, model: car.model, licensePlate: car.license_plate };
}

// ------------------------------------------------------------------------------------------ admin

async function adminRows<T = Record<string, unknown>>(db: PortalD1, sql: string, carId: number): Promise<T[]> {
  try {
    return (await db.prepare(sql).bind(carId).all<T>()).results;
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error))) return [];
    throw error;
  }
}

async function adminReceipts(db: PortalD1, carId: number) {
  const rows = await adminRows<{
    id: number;
    name: string;
    content_type: string;
    size_bytes: number;
    sha256: string;
    storage_backend: string | null;
    drive_file_id: string | null;
    expense_id: number;
  }>(
    db,
    `SELECT f.id, f.name, f.content_type, f.size_bytes, f.sha256, f.storage_backend, f.drive_file_id, e.id AS expense_id
       FROM expenses e JOIN expense_files f ON f.id = e.file_id WHERE e.car_id = ? ORDER BY f.id`,
    carId
  );
  return rows.map((r) => ({
    id: Number(r.id),
    expenseId: Number(r.expense_id),
    name: r.name,
    type: r.content_type,
    sizeBytes: Number(r.size_bytes),
    sha256: r.sha256,
    // Where the bytes are now: r2 until the nightly archive moves them, then drive. The link is the same.
    storedIn: r.storage_backend === "drive" ? "drive" : "r2",
    url: receiptUrl(Number(r.id)),
  }));
}

export async function routeCarArchiveAdmin(request: Request, db: PortalD1, path: string, method: string): Promise<Response | null> {
  const match = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/(history|archive|snapshots\/([1-9]\d*))$/);
  if (!match) return null;
  if (method !== "GET" && method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
  const carId = Number(match[1]);
  if (!Number.isSafeInteger(carId)) return json({ error: "not_found" }, 404);
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "not_found" }, 404);
  const snapshots = await listCarSnapshots(db, carId);
  if (snapshots === null) return json({ error: "conflict", reason: "migration_pending" }, 409);

  if (match[3]) {
    const row = snapshots.find((s) => Number(s.id) === Number(match[3]));
    if (!row) return json({ error: "not_found" }, 404);
    return json({
      snapshot: snapshotIndexJson(row, await snapshotVerified(row)),
      statement: parseStatement(row),
      drift: await snapshotDrift(db, car, row),
    });
  }

  const index = await Promise.all(snapshots.map(async (row) => snapshotIndexJson(row, await snapshotVerified(row))));
  const segments = (await carHistory(db, carId)).map((h) => ({
    id: Number(h.id),
    ownerId: Number(h.owner_id),
    managerId: h.manager_id === null ? null : Number(h.manager_id),
    startDate: h.start_date,
    endDate: h.end_date,
    startKind: h.start_kind,
    endKind: h.end_kind,
    reason: h.reason,
    endReason: h.end_reason,
    createdBy: h.created_by === null ? null : Number(h.created_by),
    createdAt: h.created_at,
    closedBy: h.closed_by === null ? null : Number(h.closed_by),
    closedAt: h.closed_at,
  }));
  // getCarById selects CAR_COLUMNS only; the 0022 lifecycle columns are read here (snapshots exist, so 0022 is in).
  const lifecycle = await db
    .prepare(`SELECT status, retired_at FROM cars WHERE id = ?`)
    .bind(carId)
    .first<{ status: string; retired_at: string | null }>();
  const carJson = {
    id: Number(car.id),
    ownerId: Number(car.owner_id),
    year: Number(car.year),
    make: car.make,
    model: car.model,
    licensePlate: car.license_plate,
    vin: car.vin,
    status: lifecycle?.status ?? "active",
    retiredAt: lifecycle?.retired_at ?? null,
  };
  if (match[2] === "history") return json({ car: carJson, segments, snapshots: index });

  const format = parseArchiveFormat(request);
  if (!format) return validationError({ format: "Use json or csv." });
  const [trips, expenses, payouts, ledger, assignments, receipts] = await Promise.all([
    adminRows(db, `SELECT * FROM trips WHERE car_id = ? ORDER BY start_date, id`, carId),
    adminRows(db, `SELECT * FROM expenses WHERE car_id = ? ORDER BY entry_date, id`, carId),
    adminRows(db, `SELECT * FROM payouts WHERE car_id = ? ORDER BY period_month, id`, carId),
    adminRows(db, `SELECT * FROM car_ledger WHERE car_id = ? ORDER BY entry_date, id`, carId),
    adminRows(db, `SELECT * FROM car_manager_assignments WHERE car_id = ? ORDER BY start_date, id`, carId),
    adminReceipts(db, carId),
  ]);
  const frozen = index.map((entry, i) => ({ ...entry, statement: parseStatement(snapshots[i]) }));
  const data = {
    kind: "admin_car_archive",
    generatedAt: new Date().toISOString(),
    car: carJson,
    segments,
    managerAssignments: assignments,
    snapshots: frozen,
    trips,
    expenses,
    payouts,
    ledger,
    receipts,
  };
  return archiveResponse(format, `car-${carId}-archive`, data, () => [
    ...segments.map((s) => ({ record: "segment", ...s })),
    ...assignments.map((a) => ({ record: "manager_assignment", ...a })),
    ...index.map((s) => ({ record: "snapshot", ...s })),
    ...trips.map((t) => ({ record: "trip", ...t })),
    ...expenses.map((e) => ({ record: "expense", ...e })),
    ...payouts.map((p) => ({ record: "payout", ...p })),
    ...ledger.map((l) => ({ record: "ledger", ...l })),
    ...receipts.map((r) => ({ record: "receipt", ...r })),
  ]);
}
