/**
 * Import pre-filter for closed periods (car history A2). A trip import must not abort halfway on the 0022
 * freeze triggers: before any row is written, find the lines that would land in (or move a stored trip out
 * of) a closed window, or on a retired car on/after its retire date, and leave them out. They are reported
 * back as skipped; nothing else in the import changes. Before migration 0022 nothing is skipped.
 */
import type { PortalD1 } from "./d1";
import { isMissingHistoryTable } from "./car-history";

export type ImportLineForFilter = {
  id: number;
  row_number: number;
  external_trip_id: string | null;
  start_date: string | null;
  end_date: string | null;
  car_id: number | null;
};

export type SkippedImportLine = {
  lineId: number;
  rowNumber: number;
  externalTripId: string | null;
  carId: number | null;
  date: string | null;
  reason: "period_closed" | "car_retired";
};

type Window = { car_id: number; window_start: string; window_end: string };

const CHUNK = 80;

function chunks<T>(values: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += CHUNK) out.push(values.slice(i, i + CHUNK));
  return out;
}

function isMissingStatusColumn(error: unknown): boolean {
  return /no such column:\s*(\w+\.)?status/i.test(error instanceof Error ? error.message : String(error));
}

export async function closedPeriodLines(
  db: PortalD1,
  platform: string,
  lines: ImportLineForFilter[]
): Promise<SkippedImportLine[]> {
  if (lines.length === 0) return [];
  const tripIds = [...new Set(lines.map((l) => l.external_trip_id).filter((v): v is string => !!v))];
  // Stored trips these lines would update (an update is frozen on its OLD date too).
  const stored = new Map<string, { car_id: number; date: string }>();
  for (const part of chunks(tripIds)) {
    const result = await db
      .prepare(
        `SELECT external_trip_id, car_id, COALESCE(end_date, start_date) AS date FROM trips
          WHERE platform = ? AND external_trip_id IN (${part.map(() => "?").join(", ")})`
      )
      .bind(platform, ...part)
      .all<{ external_trip_id: string; car_id: number; date: string }>();
    for (const row of result.results) stored.set(row.external_trip_id, { car_id: Number(row.car_id), date: row.date });
  }
  const carIds = new Set<number>();
  for (const l of lines) if (l.car_id !== null) carIds.add(Number(l.car_id));
  for (const s of stored.values()) carIds.add(s.car_id);
  const ids = [...carIds];
  const windows: Window[] = [];
  const retired = new Map<number, string>();
  try {
    for (const part of chunks(ids)) {
      const marks = part.map(() => "?").join(", ");
      const w = await db
        .prepare(`SELECT car_id, window_start, window_end FROM car_closing_snapshots WHERE car_id IN (${marks})`)
        .bind(...part)
        .all<Window>();
      windows.push(...w.results.map((r) => ({ ...r, car_id: Number(r.car_id) })));
      const r = await db
        .prepare(`SELECT id, retired_at FROM cars WHERE id IN (${marks}) AND status = 'retired' AND retired_at IS NOT NULL`)
        .bind(...part)
        .all<{ id: number; retired_at: string }>();
      for (const row of r.results) retired.set(Number(row.id), row.retired_at);
    }
  } catch (error) {
    if (isMissingHistoryTable(error) || /no such table:\s*car_closing_snapshots/i.test(String(error)) || isMissingStatusColumn(error)) {
      return [];
    }
    throw error;
  }
  const frozen = (carId: number, date: string) =>
    windows.some((w) => w.car_id === carId && date >= w.window_start && date < w.window_end);

  const skipped: SkippedImportLine[] = [];
  for (const line of lines) {
    const date = line.end_date ?? line.start_date;
    const carId = line.car_id === null ? null : Number(line.car_id);
    const old = line.external_trip_id ? stored.get(line.external_trip_id) : undefined;
    let reason: SkippedImportLine["reason"] | null = null;
    if ((carId !== null && date && frozen(carId, date)) || (old && frozen(old.car_id, old.date))) reason = "period_closed";
    else if (carId !== null && date && retired.has(carId) && date >= retired.get(carId)!) reason = "car_retired";
    if (reason) {
      skipped.push({ lineId: Number(line.id), rowNumber: Number(line.row_number), externalTripId: line.external_trip_id, carId, date, reason });
    }
  }
  return skipped;
}
