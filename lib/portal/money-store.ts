import type { PortalD1 } from "./d1";
import {
  REIMBURSEMENT_CHARGE_TYPES,
  isMissingRenterChargesTable,
  extraMileageColumnsReady,
  extrasColumnsReady,
  selectReimbursement,
  tripMoneyColumns,
  wheelbaseRetainedExtrasCents,
  withoutReimbursementWrite,
} from "./reimbursements";
import { WHEELBASE_PAYMENT_CUTOVER } from "./payout-statements";
import { paymentInputsForTrips } from "./wheelbase-payments";
import type { ExpenseCategory } from "./expenses";
import { plateFallbackText } from "./import/wheelbase";
import type { ExpenseWrite } from "./validate";
import { carLedgerStart, clampToLedgerStart, capEnd, carViewEnd } from "./ledger-start";
import { payoutsCarIdIsNullable } from "./owner-payouts";
import { closedPeriodLines, type SkippedImportLine } from "./import-closed-periods";
import { isMissingSchema, receiptJson } from "./receipts";
import { commitImportPayments } from "./wheelbase-payments";

export type ImportStatus = "preview" | "committed" | "discarded";
export type MatchStatus = "matched" | "unmatched" | "ambiguous" | "invalid";

export type ImportRow = {
  id: number;
  platform: string;
  original_filename: string;
  row_count: number;
  status: ImportStatus;
  created_at: string;
  created_by: number;
  committed_at: string | null;
};

export type ImportLineRow = {
  id: number;
  import_id: number;
  row_number: number;
  external_trip_id: string | null;
  external_vehicle_id: string | null;
  vin: string | null;
  plate: string | null;
  start_at: string | null;
  end_at: string | null;
  start_date: string | null;
  end_date: string | null;
  status_raw: string | null;
  gross_cents: number | null;
  platform_fees_cents: number | null;
  payout_cents: number | null;
  tax_cents: number | null;
  delivery_cents: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  extra_mileage_cents?: number | null;
  pending_payout_cents: number | null;
  has_pending: number;
  counts_as_income: number;
  match_status: MatchStatus;
  car_id: number | null;
  error: string | null;
};

export type ReviewRow = {
  id: number;
  import_id: number;
  row_number: number | null;
  kind: "unknown_type" | "unmatched_booking" | "unparsed";
  external_trip_id: string | null;
  type_raw: string | null;
  detail: string;
};

export type ExpenseRow = {
  id: number;
  car_id: number;
  entry_date: string;
  category: ExpenseCategory;
  amount_cents: number;
  note: string | null;
  created_at: string;
  updated_at: string;
  created_by: number;
  /** Receipt link, from expenses.file_id joined to expense_files. Null or absent: no receipt. */
  file_id?: number | null;
  file_name?: string | null;
  file_type?: string | null;
  file_size?: number | null;
};

export type ReportTripRow = {
  id: number;
  platform: string;
  external_trip_id: string;
  start_at: string | null;
  end_at: string | null;
  start_date: string;
  end_date: string | null;
  status: string;
  counts_as_income: number;
  gross_cents: number | null;
  platform_fees_cents: number | null;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  extra_mileage_cents?: number | null;
  pending_payout_cents: number | null;
  has_pending: number;
};

type SumRow = {
  trip_count: number;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  gross_cents: number | null;
  platform_fees_cents: number | null;
  pending_payout_cents: number;
  pending_trip_count: number;
};

type PlatformSumRow = {
  platform: string;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
};

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function filenameOf(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "upload.csv";
  const cleaned = base.replace(/[^\w.\- ()+,]+/g, "_").replace(/\s+/g, " ").trim();
  return (cleaned || "upload.csv").slice(0, 80);
}

export function importFilename(parts: string[]): string {
  const text = parts.map(filenameOf).join(" + ");
  return text.slice(0, 180) || "upload.csv";
}

export async function insertTripImport(
  db: PortalD1,
  platform: string,
  filename: string,
  rowCount: number,
  actorId: number
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO trip_imports (platform, original_filename, row_count, status, created_by)
       VALUES (?, ?, ?, 'preview', ?)`
    )
    .bind(platform, filename, rowCount, actorId)
    .run();
  return Number(result.meta.last_row_id);
}

export async function insertTripImportRow(
  db: PortalD1,
  importId: number,
  row: {
    rowNumber: number;
    externalTripId: string | null;
    externalVehicleId: string | null;
    vin: string | null;
    plate: string | null;
    startAt: string | null;
    endAt: string | null;
    startDate: string | null;
    endDate: string | null;
    status: string | null;
    grossCents: number | null;
    platformFeesCents: number | null;
    payoutCents: number | null;
    taxCents: number | null;
    deliveryCents: number | null;
    reimbursementCents?: number | null;
    extrasCents?: number | null;
    extraMileageCents?: number | null;
    pendingPayoutCents: number | null;
    hasPending: boolean;
    countsAsIncome: boolean;
    matchStatus: MatchStatus;
    carId: number | null;
    error: string | null;
  }
): Promise<void> {
  const ready = await tripMoneyColumns(db);
  const staged = await db
    .prepare(
      withoutReimbursementWrite(`INSERT INTO trip_import_rows (
         import_id, row_number, external_trip_id, external_vehicle_id, vin, plate,
         start_at, end_at, start_date, end_date, status_raw, gross_cents,
         platform_fees_cents, payout_cents, tax_cents, delivery_cents, reimbursement_cents, pending_payout_cents,
         has_pending, counts_as_income, match_status, car_id, error
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ready)
    )
    .bind(
      importId,
      row.rowNumber,
      row.externalTripId,
      row.externalVehicleId,
      row.vin,
      row.plate,
      row.startAt,
      row.endAt,
      row.startDate,
      row.endDate,
      row.status,
      row.grossCents,
      row.platformFeesCents,
      row.payoutCents,
      row.taxCents,
      row.deliveryCents,
      ...(ready ? [row.reimbursementCents ?? null] : []),
      row.pendingPayoutCents,
      row.hasPending ? 1 : 0,
      row.countsAsIncome ? 1 : 0,
      row.matchStatus,
      row.carId,
      row.error
    )
    .run();
  // 0035: the raw parsed extras (Turo Extras / Wheelbase Addon Amount). Left out before 0035.
  if (extrasColumnsReady(ready) && row.extrasCents !== undefined && row.extrasCents !== null) {
    await db
      .prepare("UPDATE trip_import_rows SET extras_cents = ? WHERE id = ?")
      .bind(row.extrasCents, Number(staged.meta.last_row_id))
      .run();
  }
  // 0041: the raw parsed extra mileage (Turo Excess distance / Wheelbase Mileage Fee). Left out before 0041.
  if (extraMileageColumnsReady(ready) && row.extraMileageCents !== undefined && row.extraMileageCents !== null) {
    await db
      .prepare("UPDATE trip_import_rows SET extra_mileage_cents = ? WHERE id = ?")
      .bind(row.extraMileageCents, Number(staged.meta.last_row_id))
      .run();
  }
}

/** Pre-tax toll/fuel renter_charges on one Wheelbase booking, any status. 0 before migration 0031. */
export async function tollFuelChargesCents(db: PortalD1, bookingId: string): Promise<number> {
  try {
    const row = await db
      .prepare(
        "SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM renter_charges WHERE platform = 'wheelbase' AND booking_id = ? AND type IN (" +
          REIMBURSEMENT_CHARGE_TYPES.map(() => "?").join(", ") +
          ")"
      )
      .bind(bookingId, ...REIMBURSEMENT_CHARGE_TYPES)
      .first<{ cents: number }>();
    return Math.max(0, Number(row?.cents ?? 0));
  } catch (error) {
    if (isMissingRenterChargesTable(error)) return 0;
    throw error;
  }
}

/**
 * 0035: store a committed line's retained extras. Turo: the parsed Extras. Wheelbase: Addon Amount after the
 * double-deduction guard (wheelbaseRetainedExtrasCents) against the booking's toll/fuel renter charges, which PR #128
 * already treats as reimbursements. A NULL line (not parsed) never reaches here, so the stored value is kept.
 */
async function writeTripExtras(
  db: PortalD1,
  platform: string,
  line: { external_trip_id: string | null; extras_cents?: number | null; payout_cents: number | null; tax_cents: number | null }
): Promise<void> {
  if (!line.external_trip_id || line.extras_cents === null || line.extras_cents === undefined) return;
  const cents =
    platform === "wheelbase"
      ? (wheelbaseRetainedExtrasCents({
          addonCents: line.extras_cents,
          tollFuelChargesCents: await tollFuelChargesCents(db, line.external_trip_id),
          payoutCents: line.payout_cents,
          taxCents: line.tax_cents,
        }) ?? 0)
      : Math.max(0, line.extras_cents);
  await db
    .prepare("UPDATE trips SET extras_cents = ? WHERE platform = ? AND external_trip_id = ?")
    .bind(cents, platform, line.external_trip_id)
    .run();
}

export async function insertReviewItem(
  db: PortalD1,
  importId: number,
  item: {
    rowNumber: number | null;
    kind: ReviewRow["kind"];
    externalTripId: string | null;
    typeRaw: string | null;
    detail: Record<string, string>;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO import_review_items (
         import_id, row_number, kind, external_trip_id, type_raw, detail
       ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      importId,
      item.rowNumber,
      item.kind,
      item.externalTripId,
      item.typeRaw,
      JSON.stringify(item.detail)
    )
    .run();
}

export async function getTripImport(db: PortalD1, id: number): Promise<ImportRow | null> {
  return db
    .prepare(
      `SELECT id, platform, original_filename, row_count, status, created_at, created_by, committed_at
       FROM trip_imports WHERE id = ?`
    )
    .bind(id)
    .first<ImportRow>();
}

export async function listTripImports(db: PortalD1): Promise<ImportRow[]> {
  const result = await db
    .prepare(
      `SELECT id, platform, original_filename, row_count, status, created_at, created_by, committed_at
       FROM trip_imports ORDER BY id DESC LIMIT 50`
    )
    .bind()
    .all<ImportRow>();
  return result.results;
}

export async function listImportLines(db: PortalD1, importId: number): Promise<ImportLineRow[]> {
  const ready = await tripMoneyColumns(db);
  const result = await db
    .prepare(
      selectReimbursement(`SELECT id, import_id, row_number, external_trip_id, external_vehicle_id, vin, plate,
              start_at, end_at, start_date, end_date, status_raw, gross_cents, platform_fees_cents,
              payout_cents, tax_cents, delivery_cents, reimbursement_cents, pending_payout_cents, has_pending, counts_as_income,
              match_status, car_id, error
       FROM trip_import_rows WHERE import_id = ? ORDER BY row_number, id`, ready)
    )
    .bind(importId)
    .all<ImportLineRow>();
  return result.results;
}

export async function listReviewItems(db: PortalD1, importId: number): Promise<ReviewRow[]> {
  const result = await db
    .prepare(
      `SELECT id, import_id, row_number, kind, external_trip_id, type_raw, detail
       FROM import_review_items WHERE import_id = ? ORDER BY id`
    )
    .bind(importId)
    .all<ReviewRow>();
  return result.results;
}

export async function rememberPlatformVehicle(
  db: PortalD1,
  carId: number,
  platform: string,
  externalVehicleId: string,
  actorId: number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO car_platform_ids (car_id, platform, external_vehicle_id, created_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(platform, external_vehicle_id) DO UPDATE SET
         car_id = excluded.car_id,
         created_by = excluded.created_by`
    )
    .bind(carId, platform, externalVehicleId, actorId)
    .run();
}

export async function assignImportLine(
  db: PortalD1,
  importId: number,
  rowId: number,
  carId: number,
  actorId: number
): Promise<"ok" | "missing" | "closed" | "car"> {
  const header = await getTripImport(db, importId);
  if (!header) return "missing";
  if (header.status !== "preview") return "closed";
  const line = await db
    .prepare(
      `SELECT id, external_vehicle_id FROM trip_import_rows WHERE id = ? AND import_id = ?`
    )
    .bind(rowId, importId)
    .first<{ id: number; external_vehicle_id: string | null }>();
  if (!line) return "missing";
  const car = await db.prepare(`SELECT id FROM cars WHERE id = ?`).bind(carId).first<{ id: number }>();
  if (!car) return "car";
  await db
    .prepare(
      `UPDATE trip_import_rows
       SET car_id = ?, match_status = 'matched', error = NULL
       WHERE id = ? AND import_id = ?`
    )
    .bind(carId, rowId, importId)
    .run();
  if (line.external_vehicle_id) {
    await rememberPlatformVehicle(db, carId, header.platform, line.external_vehicle_id, actorId);
  }
  return "ok";
}

export async function skipImportLine(
  db: PortalD1,
  importId: number,
  rowId: number
): Promise<"ok" | "missing" | "closed"> {
  const header = await getTripImport(db, importId);
  if (!header) return "missing";
  if (header.status !== "preview") return "closed";
  const result = await db
    .prepare(
      `UPDATE trip_import_rows
       SET match_status = 'invalid', car_id = NULL, error = 'skipped', counts_as_income = 0
       WHERE id = ? AND import_id = ?`
    )
    .bind(rowId, importId)
    .run();
  return result.meta.changes > 0 ? "ok" : "missing";
}

export async function discardImportLine(
  db: PortalD1,
  importId: number,
  rowId: number
): Promise<"ok" | "missing" | "closed" | "not_invalid"> {
  const header = await getTripImport(db, importId);
  if (!header) return "missing";
  if (header.status !== "preview") return "closed";
  const line = await db
    .prepare(`SELECT match_status FROM trip_import_rows WHERE id = ? AND import_id = ?`)
    .bind(rowId, importId)
    .first<{ match_status: MatchStatus }>();
  if (!line) return "missing";
  if (line.match_status !== "invalid") return "not_invalid";
  await db
    .prepare(`DELETE FROM trip_import_rows WHERE id = ? AND import_id = ?`)
    .bind(rowId, importId)
    .run();
  return "ok";
}

export async function discardTripImport(
  db: PortalD1,
  importId: number
): Promise<"ok" | "missing" | "closed"> {
  const header = await getTripImport(db, importId);
  if (!header) return "missing";
  if (header.status !== "preview") return "closed";
  await db
    .prepare(`UPDATE trip_imports SET status = 'discarded' WHERE id = ?`)
    .bind(importId)
    .run();
  return "ok";
}

export async function commitTripImport(
  db: PortalD1,
  importId: number,
  actorId: number
): Promise<
  | { ok: true; skippedClosedPeriod: SkippedImportLine[]; inserted: number; updated: number; skippedInvalid: number }
  | "missing"
  | "closed"
  | "unresolved"
  | "bad_row"
> {
  const header = await getTripImport(db, importId);
  if (!header) return "missing";
  if (header.status !== "preview") return "closed";
  const lines = await listImportLines(db, importId);
  if (lines.some((line) => line.match_status === "unmatched" || line.match_status === "ambiguous")) {
    return "unresolved";
  }
  const ready = lines.filter((line) => line.match_status === "matched");
  for (const line of ready) {
    if (
      line.car_id === null ||
      line.payout_cents === null ||
      !line.start_date ||
      !line.status_raw ||
      !line.external_trip_id
    ) {
      return "bad_row";
    }
  }
  // Car history (A2): leave out lines that would hit a closed window or a retired car, before any write.
  const skippedClosedPeriod = await closedPeriodLines(db, header.platform, ready);
  const skippedIds = new Set(skippedClosedPeriod.map((line) => line.lineId));
  const written = ready.filter((row) => !skippedIds.has(Number(row.id)));
  // Counts only: which written lines update a trip already stored (same platform + external id). The upsert
  // below is what makes a re-import idempotent; this read does not change what is written.
  const storedIds = await storedTripIds(
    db,
    header.platform,
    written.map((line) => line.external_trip_id).filter((id): id is string => !!id)
  );
  let updated = 0;
  for (const line of written) if (line.external_trip_id && storedIds.has(line.external_trip_id)) updated += 1;
  const inserted = written.length - updated;
  const reimbReady = await tripMoneyColumns(db);
  for (const line of written) {
    await db
      .prepare(
        withoutReimbursementWrite(`INSERT INTO trips (
           car_id, platform, external_trip_id, start_at, end_at, start_date, end_date,
           status, counts_as_income, gross_cents, platform_fees_cents, payout_cents,
           tax_cents, delivery_cents, reimbursement_cents, pending_payout_cents, has_pending, import_id, updated_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, COALESCE(?, 0), ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')
         )
         ON CONFLICT(platform, external_trip_id) DO UPDATE SET
           car_id = excluded.car_id,
           start_at = excluded.start_at,
           end_at = excluded.end_at,
           start_date = excluded.start_date,
           end_date = excluded.end_date,
           status = excluded.status,
           counts_as_income = excluded.counts_as_income,
           gross_cents = excluded.gross_cents,
           platform_fees_cents = excluded.platform_fees_cents,
           payout_cents = excluded.payout_cents,
           tax_cents = excluded.tax_cents,
           delivery_cents = COALESCE(excluded.delivery_cents, trips.delivery_cents),
           -- 0034: a line that parsed reimbursements (Turo) sets them; NULL (Wheelbase, older previews) keeps the stored value.
           reimbursement_cents = CASE WHEN ? IS NULL THEN trips.reimbursement_cents ELSE excluded.reimbursement_cents END,
           pending_payout_cents = excluded.pending_payout_cents,
           has_pending = excluded.has_pending,
           import_id = excluded.import_id,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`, reimbReady)
      )
      .bind(
        line.car_id,
        header.platform,
        line.external_trip_id,
        line.start_at,
        line.end_at,
        line.start_date,
        line.end_date,
        line.status_raw,
        line.counts_as_income ? 1 : 0,
        line.gross_cents,
        line.platform_fees_cents,
        line.payout_cents,
        line.tax_cents,
        line.delivery_cents,
        ...(reimbReady ? [line.reimbursement_cents ?? null] : []),
        line.pending_payout_cents,
        line.has_pending ? 1 : 0,
        importId,
        ...(reimbReady ? [line.reimbursement_cents ?? null] : [])
      )
      .run();
    if (extrasColumnsReady(reimbReady) && line.extras_cents !== null && line.extras_cents !== undefined && line.external_trip_id) {
      await writeTripExtras(db, header.platform, line);
    }
    if (
      extraMileageColumnsReady(reimbReady) &&
      line.extra_mileage_cents !== null &&
      line.extra_mileage_cents !== undefined &&
      line.external_trip_id
    ) {
      await db
        .prepare("UPDATE trips SET extra_mileage_cents = ? WHERE platform = ? AND external_trip_id = ?")
        .bind(Math.max(0, line.extra_mileage_cents), header.platform, line.external_trip_id)
        .run();
    }
    if (line.external_vehicle_id && line.car_id !== null) {
      await rememberPlatformVehicle(db, line.car_id, header.platform, line.external_vehicle_id, actorId);
    }
  }
  // FE-76: keep the payments of the Wheelbase trips this commit wrote. Never deletes or zeroes stored rows.
  if (header.platform === "wheelbase") {
    await commitImportPayments(
      db,
      importId,
      written.map((line) => line.external_trip_id).filter((id): id is string => !!id)
    );
  }
  await db
    .prepare(
      `UPDATE trip_imports
       SET status = 'committed', committed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ?`
    )
    .bind(importId)
    .run();
  const skippedInvalid = lines.filter((line) => line.match_status === "invalid").length;
  return { ok: true, skippedClosedPeriod, inserted, updated, skippedInvalid };
}

/** External trip ids (of the given ones) already stored as trips for this platform. Chunked IN reads. */
async function storedTripIds(db: PortalD1, platform: string, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  const found = new Set<string>();
  for (let i = 0; i < unique.length; i += 80) {
    const part = unique.slice(i, i + 80);
    const result = await db
      .prepare(
        `SELECT external_trip_id FROM trips WHERE platform = ? AND external_trip_id IN (${part.map(() => "?").join(", ")})`
      )
      .bind(platform, ...part)
      .all<{ external_trip_id: string }>();
    for (const row of result.results) found.add(row.external_trip_id);
  }
  return found;
}

function lineJson(row: ImportLineRow) {
  return {
    id: Number(row.id),
    rowNumber: Number(row.row_number),
    externalTripId: row.external_trip_id,
    externalVehicleId: row.external_vehicle_id,
    vin: row.vin,
    plate: row.plate,
    plateFallback: plateFallbackText(row.plate),
    startAt: row.start_at,
    endAt: row.end_at,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status_raw,
    grossCents: num(row.gross_cents),
    platformFeesCents: num(row.platform_fees_cents),
    payoutCents: num(row.payout_cents),
    taxCents: num(row.tax_cents),
    deliveryCents: num(row.delivery_cents),
    pendingPayoutCents: num(row.pending_payout_cents),
    hasPending: Number(row.has_pending) === 1,
    countsAsIncome: Number(row.counts_as_income) === 1,
    matchStatus: row.match_status,
    carId: row.car_id === null ? null : Number(row.car_id),
    error: row.error,
  };
}

function reviewJson(row: ReviewRow) {
  let detail: Record<string, string> = {};
  try {
    const parsed = JSON.parse(row.detail) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") detail[key] = value;
      }
    }
  } catch {
    detail = {};
  }
  return {
    id: Number(row.id),
    rowNumber: row.row_number === null ? null : Number(row.row_number),
    kind: row.kind,
    externalTripId: row.external_trip_id,
    typeRaw: row.type_raw,
    detail,
  };
}

export async function importReviewPayload(db: PortalD1, id: number) {
  const header = await getTripImport(db, id);
  if (!header) return null;
  const lines = await listImportLines(db, id);
  const reviews = await listReviewItems(db, id);
  const reviewItems = reviews.map(reviewJson);
  const mapped = lines.map(lineJson);
  const count = (status: MatchStatus) => mapped.filter((line) => line.matchStatus === status).length;
  return {
    import: {
      id: Number(header.id),
      platform: header.platform,
      filename: header.original_filename,
      rowCount: Number(header.row_count),
      status: header.status,
      createdAt: header.created_at,
      committedAt: header.committed_at,
      counts: {
        total: mapped.length,
        matched: count("matched"),
        unmatched: count("unmatched"),
        ambiguous: count("ambiguous"),
        invalid: count("invalid"),
      },
    },
    rows: mapped,
    unmatched: mapped.filter((line) => line.matchStatus === "unmatched"),
    ambiguous: mapped.filter((line) => line.matchStatus === "ambiguous"),
    invalid: mapped.filter((line) => line.matchStatus === "invalid"),
    // Rows the re-apply stamped resolved (detail.resolved_at) are listed apart, so the page's
    // "Needs a mapping" section only shows rows that still need one.
    reviewItems: reviewItems.filter((item) => !isResolvedReviewItem(item)),
    resolvedReviewItems: reviewItems.filter((item) => isResolvedReviewItem(item)),
    resolvedCount: reviewItems.filter((item) => isResolvedReviewItem(item)).length,
  };
}

/** True when the re-apply stamped this review row resolved (detail.resolved_at is a non-empty string). */
function isResolvedReviewItem(item: { detail: Record<string, string> }): boolean {
  const stamp = item.detail.resolved_at;
  return typeof stamp === "string" && stamp.trim() !== "";
}

export async function insertExpense(
  db: PortalD1,
  carId: number,
  expense: ExpenseWrite,
  actorId: number,
  fileId?: number
): Promise<number> {
  const result =
    fileId === undefined
      ? await db
          .prepare(
            `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(carId, expense.entryDate, expense.category, expense.amountCents, expense.note, actorId)
          .run()
      : await db
          .prepare(
            `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by, file_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(carId, expense.entryDate, expense.category, expense.amountCents, expense.note, actorId, fileId)
          .run();
  return Number(result.meta.last_row_id);
}

/** Point an expense at a stored file, or clear it (null). The file row and object stay on record. */
export async function setExpenseFile(
  db: PortalD1,
  carId: number,
  expenseId: number,
  fileId: number | null
): Promise<void> {
  await db
    .prepare(
      `UPDATE expenses SET file_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND car_id = ?`
    )
    .bind(fileId, expenseId, carId)
    .run();
}

export async function updateExpense(
  db: PortalD1,
  carId: number,
  expenseId: number,
  expense: ExpenseWrite
): Promise<void> {
  await db
    .prepare(
      `UPDATE expenses
       SET entry_date = ?, category = ?, amount_cents = ?, note = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND car_id = ?`
    )
    .bind(expense.entryDate, expense.category, expense.amountCents, expense.note, expenseId, carId)
    .run();
}

export async function deleteExpense(db: PortalD1, carId: number, expenseId: number): Promise<void> {
  await db.prepare(`DELETE FROM expenses WHERE id = ? AND car_id = ?`).bind(expenseId, carId).run();
}

const EXPENSE_COLUMNS = "id, car_id, entry_date, category, amount_cents, note, created_at, updated_at, created_by";
const EXPENSE_FILE_COLUMNS = `e.id, e.car_id, e.entry_date, e.category, e.amount_cents, e.note, e.created_at, e.updated_at, e.created_by,
       e.file_id, f.name AS file_name, f.content_type AS file_type, f.size_bytes AS file_size`;

/**
 * Runs the expense SELECT with the receipt join. Before migration 0018 is applied the join cannot
 * run, so it falls back to the plain columns and every expense reads as having no receipt.
 */
async function selectExpenses(
  db: PortalD1,
  tail: string,
  binds: unknown[]
): Promise<ExpenseRow[]> {
  try {
    const result = await db
      .prepare(`SELECT ${EXPENSE_FILE_COLUMNS} FROM expenses e LEFT JOIN expense_files f ON f.id = e.file_id ${tail}`)
      .bind(...binds)
      .all<ExpenseRow>();
    return result.results;
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    const result = await db
      .prepare(`SELECT ${EXPENSE_COLUMNS} FROM expenses e ${tail}`)
      .bind(...binds)
      .all<ExpenseRow>();
    return result.results;
  }
}

export async function getExpense(
  db: PortalD1,
  carId: number,
  expenseId: number
): Promise<ExpenseRow | null> {
  const rows = await selectExpenses(db, `WHERE e.id = ? AND e.car_id = ?`, [expenseId, carId]);
  return rows[0] ?? null;
}

/** Expenses that count: dated on or after the car's ledger start (see ledger-start.ts). */
export async function listExpenses(
  db: PortalD1,
  carId: number,
  bounds?: { start: string; end: string },
  knownLedgerStart?: string
): Promise<ExpenseRow[]> {
  const ledgerStart = knownLedgerStart ?? (await carLedgerStart(db, carId));
  // Owner view: a past owner's window ends (A1b); admin and team reads are never capped.
  const viewEnd = await carViewEnd(db, carId);
  if (bounds || viewEnd !== null) {
    const counted = clampToLedgerStart(
      { start: bounds?.start ?? ledgerStart, end: capEnd(bounds?.end, viewEnd)! },
      ledgerStart
    );
    return selectExpenses(
      db,
      `WHERE e.car_id = ? AND e.entry_date >= ? AND e.entry_date < ? ORDER BY e.entry_date, e.id`,
      [carId, counted.start, counted.end]
    );
  }
  return selectExpenses(db, `WHERE e.car_id = ? AND e.entry_date >= ? ORDER BY e.entry_date, e.id`, [
    carId,
    ledgerStart,
  ]);
}

export function expenseJson(row: ExpenseRow) {
  return {
    id: Number(row.id),
    carId: Number(row.car_id),
    entryDate: row.entry_date,
    category: row.category,
    amountCents: Number(row.amount_cents),
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: Number(row.created_by),
  };
}

/**
 * Portal (admin and owner) view of an expense: expenseJson plus its receipt link. The team
 * connector keeps using plain expenseJson, so connector output never carries file metadata.
 */
export function expenseWithReceiptJson(row: ExpenseRow) {
  return {
    ...expenseJson(row),
    receipt: receiptJson({
      file_id: row.file_id ?? null,
      file_name: row.file_name ?? null,
      file_type: row.file_type ?? null,
      file_size: row.file_size ?? null,
    }),
  };
}

const TRIP_SUM_SQL = `SELECT
  COUNT(*) AS trip_count,
  COALESCE(SUM(payout_cents), 0) AS payout_cents,
  SUM(tax_cents) AS tax_cents,
  COALESCE(SUM(delivery_cents), 0) AS delivery_cents,
  COALESCE(SUM(reimbursement_cents), 0) AS reimbursement_cents,
  SUM(gross_cents) AS gross_cents,
  SUM(platform_fees_cents) AS platform_fees_cents,
  COALESCE(SUM(CASE WHEN has_pending = 1 THEN COALESCE(pending_payout_cents, 0) ELSE 0 END), 0) AS pending_payout_cents,
  COALESCE(SUM(CASE WHEN has_pending = 1 THEN 1 ELSE 0 END), 0) AS pending_trip_count
FROM trips
WHERE car_id = ? AND counts_as_income = 1`;

/**
 * Matched Wheelbase toll/fuel Manual Charge deposits (see reimbursements.ts), per counted Wheelbase trip, so the
 * report agrees with statements and manager pay. Same rule as statements: only trips on the payment method
 * (counted income, on or after the cutover) are adjusted, and the trip counts in the month it ends.
 */
async function wheelbaseReimbursements(
  db: PortalD1,
  carId: number,
  from: string,
  viewEnd: string | null
): Promise<{ externalTripId: string; date: string; cents: number }[]> {
  const floor = from > WHEELBASE_PAYMENT_CUTOVER ? from : WHEELBASE_PAYMENT_CUTOVER;
  const rows = (
    await db
      .prepare(
        `SELECT external_trip_id, COALESCE(end_date, start_date) AS date FROM trips
          WHERE car_id = ? AND platform = 'wheelbase' AND counts_as_income = 1 AND COALESCE(end_date, start_date) >= ?
          ORDER BY id`
      )
      .bind(carId, floor)
      .all<{ external_trip_id: string; date: string }>()
  ).results.filter((row) => viewEnd === null || row.date < viewEnd);
  if (rows.length === 0) return [];
  const payments = await paymentInputsForTrips(
    db,
    rows.map((row) => ({ platform: "wheelbase", externalTripId: row.external_trip_id }))
  );
  const out: { externalTripId: string; date: string; cents: number }[] = [];
  for (const row of rows) {
    const cents = (payments.get(row.external_trip_id) ?? [])
      .filter((payment) => payment.reimbursement)
      .reduce((sum, payment) => sum + payment.payoutCents, 0);
    if (cents !== 0) out.push({ externalTripId: row.external_trip_id, date: row.date, cents });
  }
  return out;
}

function extraIn(extra: readonly { date: string; cents: number }[], start: string | undefined, end: string | undefined): number {
  return extra
    .filter((row) => (start === undefined || row.date >= start) && (end === undefined || row.date < end))
    .reduce((sum, row) => sum + row.cents, 0);
}

function totalsFrom(sum: SumRow | null, expenseCents: number, extraReimbursementCents = 0) {
  const tripCount = Number(sum?.trip_count ?? 0);
  const payoutCents = Number(sum?.payout_cents ?? 0);
  const taxCents = tripCount === 0 || sum?.tax_cents === null || sum?.tax_cents === undefined
    ? null
    : Number(sum.tax_cents);
  const deliveryCents = Number(sum?.delivery_cents ?? 0);
  const reimbursementCents = Math.max(0, Number(sum?.reimbursement_cents ?? 0)) + Math.max(0, Number(sum?.extras_cents ?? 0)) + extraReimbursementCents;
  // Owner income excludes delivery (company/manager money) and reimbursements (tolls, gas, EV charging):
  // both are inside payout but are not the owner's. payout = income + tax + delivery + reimbursements.
  const incomeCents = payoutCents - (taxCents ?? 0) - deliveryCents - reimbursementCents;
  return {
    payoutCents,
    taxCents,
    deliveryCents,
    incomeCents,
    expenseCents,
    netCents: incomeCents - expenseCents,
    grossCents: tripCount === 0 || sum?.gross_cents === null || sum?.gross_cents === undefined
      ? null
      : Number(sum.gross_cents),
    platformFeesCents:
      tripCount === 0 || sum?.platform_fees_cents === null || sum?.platform_fees_cents === undefined
        ? null
        : Number(sum.platform_fees_cents),
    pendingPayoutCents: Number(sum?.pending_payout_cents ?? 0),
    pendingTripCount: Number(sum?.pending_trip_count ?? 0),
  };
}

/** Rows dated before the car's ledger start never count (see ledger-start.ts). */
function countedRange(ledgerStart: string, bounds?: { start?: string; end?: string }) {
  const start = bounds?.start && bounds.start > ledgerStart ? bounds.start : ledgerStart;
  return { start, end: bounds?.end };
}

async function expenseSum(
  db: PortalD1,
  carId: number,
  ledgerStart: string,
  bounds?: { start?: string; end: string }
): Promise<number> {
  const range = countedRange(ledgerStart, bounds);
  const row = range.end
    ? await db
        .prepare(
          `SELECT COALESCE(SUM(amount_cents), 0) AS expense_cents
           FROM expenses WHERE car_id = ? AND entry_date >= ? AND entry_date < ?`
        )
        .bind(carId, range.start, range.end)
        .first<{ expense_cents: number }>()
    : await db
        .prepare(
          `SELECT COALESCE(SUM(amount_cents), 0) AS expense_cents
           FROM expenses WHERE car_id = ? AND entry_date >= ?`
        )
        .bind(carId, range.start)
        .first<{ expense_cents: number }>();
  return Number(row?.expense_cents ?? 0);
}

async function tripSum(
  db: PortalD1,
  carId: number,
  ledgerStart: string,
  bounds?: { start?: string; end: string }
): Promise<SumRow | null> {
  const range = countedRange(ledgerStart, bounds);
  if (range.end) {
    return db
      .prepare(`${selectReimbursement(TRIP_SUM_SQL, await tripMoneyColumns(db))} AND COALESCE(end_date, start_date) >= ? AND COALESCE(end_date, start_date) < ?`)
      .bind(carId, range.start, range.end)
      .first<SumRow>();
  }
  return db
    .prepare(`${selectReimbursement(TRIP_SUM_SQL, await tripMoneyColumns(db))} AND COALESCE(end_date, start_date) >= ?`)
    .bind(carId, range.start)
    .first<SumRow>();
}

export async function carMoneyReport(db: PortalD1, carId: number, month: string, monthRange: { start: string; end: string }) {
  const ready = await tripMoneyColumns(db);
  const ledgerStart = await carLedgerStart(db, carId);
  // Owner view: everything is capped at the end of the owner's window (a past owner, or a retired car).
  const viewEnd = await carViewEnd(db, carId);
  const bounds = { start: monthRange.start, end: capEnd(monthRange.end, viewEnd)! };
  const allTime = viewEnd === null ? undefined : { end: viewEnd };
  const counted = clampToLedgerStart(bounds, ledgerStart);
  const wheelbaseExtra = await wheelbaseReimbursements(db, carId, ledgerStart, viewEnd);
  const [monthSum, toDateSum, allSum, monthExpenses, toDateExpenses, allExpenses, trips, expenses, platforms] =
    await Promise.all([
      tripSum(db, carId, ledgerStart, bounds),
      tripSum(db, carId, ledgerStart, { end: bounds.end }),
      tripSum(db, carId, ledgerStart, allTime),
      expenseSum(db, carId, ledgerStart, bounds),
      expenseSum(db, carId, ledgerStart, { end: bounds.end }),
      expenseSum(db, carId, ledgerStart, allTime),
      db
        .prepare(
          selectReimbursement(`SELECT id, platform, external_trip_id, start_at, end_at, start_date, end_date, status,
                  counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents,
                  delivery_cents, reimbursement_cents, pending_payout_cents, has_pending
           FROM trips
           WHERE car_id = ? AND COALESCE(end_date, start_date) >= ? AND COALESCE(end_date, start_date) < ?
           ORDER BY COALESCE(end_date, start_date), id`, ready)
        )
        .bind(carId, counted.start, counted.end)
        .all<ReportTripRow>(),
      listExpenses(db, carId, bounds, ledgerStart),
      db
        .prepare(
          selectReimbursement(`SELECT platform, COALESCE(SUM(payout_cents), 0) AS payout_cents, SUM(tax_cents) AS tax_cents,
                  COALESCE(SUM(delivery_cents), 0) AS delivery_cents,
                  COALESCE(SUM(reimbursement_cents), 0) AS reimbursement_cents
           FROM trips
           WHERE car_id = ? AND counts_as_income = 1 AND COALESCE(end_date, start_date) >= ? AND COALESCE(end_date, start_date) < ?
           GROUP BY platform
           ORDER BY platform`, ready)
        )
        .bind(carId, counted.start, counted.end)
        .all<PlatformSumRow>(),
    ]);

  return {
    month,
    attribution: "A trip counts entirely in the month it ends. Trips are not split across months.",
    ledgerStartDate: ledgerStart,
    monthTotals: totalsFrom(monthSum, monthExpenses, extraIn(wheelbaseExtra, counted.start, counted.end)),
    toDate: totalsFrom(toDateSum, toDateExpenses, extraIn(wheelbaseExtra, ledgerStart, bounds.end)),
    allTime: totalsFrom(allSum, allExpenses, extraIn(wheelbaseExtra, ledgerStart, allTime?.end)),
    platforms: platforms.results.map((row) => {
      const payoutCents = Number(row.payout_cents);
      const taxCents = row.tax_cents === null || row.tax_cents === undefined ? null : Number(row.tax_cents);
      const deliveryCents = Number(row.delivery_cents ?? 0);
      const reimbursementCents =
        Math.max(0, Number(row.reimbursement_cents ?? 0)) +
        Math.max(0, Number(row.extras_cents ?? 0)) +
        (row.platform === "wheelbase" ? extraIn(wheelbaseExtra, counted.start, counted.end) : 0);
      return {
        platform: row.platform,
        payoutCents,
        taxCents,
        deliveryCents,
        incomeCents: payoutCents - (taxCents ?? 0) - deliveryCents - reimbursementCents,
      };
    }),
    trips: trips.results.map((row) => ({
      id: Number(row.id),
      platform: row.platform,
      externalTripId: row.external_trip_id,
      startAt: row.start_at,
      endAt: row.end_at,
      startDate: row.start_date,
      endDate: row.end_date,
      status: row.status,
      countsAsIncome: Number(row.counts_as_income) === 1,
      grossCents: num(row.gross_cents),
      platformFeesCents: num(row.platform_fees_cents),
      payoutCents: Number(row.payout_cents),
      taxCents: num(row.tax_cents),
      deliveryCents: num(row.delivery_cents),
      reimbursementCents:
        Math.max(0, Number(row.reimbursement_cents ?? 0)) +
        Math.max(0, Number(row.extras_cents ?? 0)) +
        (row.platform === "wheelbase" && Number(row.counts_as_income) === 1
          ? wheelbaseExtra.filter((extra) => extra.externalTripId === row.external_trip_id).reduce((sum, extra) => sum + extra.cents, 0)
          : 0),
      extraMileageCents: Math.max(0, Number(row.extra_mileage_cents ?? 0)),
      pendingPayoutCents: num(row.pending_payout_cents),
      hasPending: Number(row.has_pending) === 1,
    })),
    expenses: expenses.map(expenseWithReceiptJson),
  };
}

export async function carDeleteConflict(
  db: PortalD1,
  carId: number
): Promise<"car_has_trips" | "car_has_expenses" | "car_has_payouts" | "car_has_connector_history" | null> {
  const trips = await db
    .prepare(`SELECT 1 AS ok FROM trips WHERE car_id = ? LIMIT 1`)
    .bind(carId)
    .first<{ ok: number }>();
  if (trips) return "car_has_trips";
  const expenses = await db
    .prepare(`SELECT 1 AS ok FROM expenses WHERE car_id = ? LIMIT 1`)
    .bind(carId)
    .first<{ ok: number }>();
  if (expenses) return "car_has_expenses";
  // Owner-tagged payouts belong to the owner, not the car (0049). Legacy rows with no owner_id still
  // follow the car, and before 0049 car_id is NOT NULL so any payout still blocks the delete.
  try {
    const payouts = await db
      .prepare(`SELECT owner_id FROM payouts WHERE car_id = ?`)
      .bind(carId)
      .all<{ owner_id: number | null }>();
    if (payouts.results.length > 0) {
      const nullable = await payoutsCarIdIsNullable(db);
      const legacy = payouts.results.some((row) => row.owner_id === null || row.owner_id === undefined);
      if (!nullable || legacy) return "car_has_payouts";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such column:?\s*(\w+\.)?owner_id/i.test(message)) throw error;
    const payouts = await db
      .prepare(`SELECT 1 AS ok FROM payouts WHERE car_id = ? LIMIT 1`)
      .bind(carId)
      .first<{ ok: number }>();
    if (payouts) return "car_has_payouts";
  }
  const history = await db
    .prepare(`SELECT 1 AS ok FROM team_write_log WHERE car_id = ? LIMIT 1`)
    .bind(carId)
    .first<{ ok: number }>();
  if (history) return "car_has_connector_history";
  return null;
}
