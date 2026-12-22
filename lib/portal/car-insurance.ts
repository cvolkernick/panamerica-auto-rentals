/**
 * Car-level insurance status (FE-181, migration 0047). One source of truth for the stored values, the display
 * labels, API validation, the badge UI and the tests.
 *
 * cars.insurance_status: "active" | "pending" | "inactive" | null (null = not set yet)
 * cars.insurance_type:   "liability_only" | "full_coverage" | null (null = not set yet)
 *
 * Storage lives here too: reads fall back to null before 0047 (columns absent), and a write that sets a
 * non-null value before 0047 reports "migration_pending" instead of failing.
 */
import type { PortalD1 } from "./d1";

export const INSURANCE_STATUSES = ["active", "pending", "inactive"] as const;
export type InsuranceStatus = (typeof INSURANCE_STATUSES)[number];

export const INSURANCE_TYPES = ["liability_only", "full_coverage"] as const;
export type InsuranceType = (typeof INSURANCE_TYPES)[number];

export type CarInsurance = {
  insuranceStatus: InsuranceStatus | null;
  insuranceType: InsuranceType | null;
};

export const INSURANCE_STATUS_LABELS: Record<InsuranceStatus, string> = {
  active: "Active",
  pending: "Pending",
  inactive: "Uninsured",
};

export const INSURANCE_TYPE_LABELS: Record<InsuranceType, string> = {
  liability_only: "Liability Only",
  full_coverage: "Liability & Collision",
};

export const INSURANCE_NOT_SET_LABEL = "Insurance not set";

/** Badge tone: emerald for Active, amber for Pending, rose for Uninsured, muted when not set. */
export type InsuranceTone = "emerald" | "amber" | "rose" | "muted";

export function isInsuranceStatus(value: unknown): value is InsuranceStatus {
  return typeof value === "string" && (INSURANCE_STATUSES as readonly string[]).includes(value);
}

export function isInsuranceType(value: unknown): value is InsuranceType {
  return typeof value === "string" && (INSURANCE_TYPES as readonly string[]).includes(value);
}

/** Stored status if it is one of the allowed values, else null (unknown or missing reads as not set). */
export function insuranceStatusOf(value: unknown): InsuranceStatus | null {
  return isInsuranceStatus(value) ? value : null;
}

export function insuranceTypeOf(value: unknown): InsuranceType | null {
  return isInsuranceType(value) ? value : null;
}

export function insuranceTone(status: InsuranceStatus | null | undefined): InsuranceTone {
  switch (status) {
    case "active":
      return "emerald";
    case "pending":
      return "amber";
    case "inactive":
      return "rose";
    default:
      return "muted";
  }
}

/**
 * Compact badge text: "Active · Liability & Collision", "Pending · Liability Only", "Uninsured",
 * "Liability Only" (type set, status not), or "Insurance not set" when neither is set.
 */
export function insuranceBadgeLabel(
  status: InsuranceStatus | null | undefined,
  type: InsuranceType | null | undefined
): string {
  const s = insuranceStatusOf(status);
  const t = insuranceTypeOf(type);
  if (s && t) return `${INSURANCE_STATUS_LABELS[s]} · ${INSURANCE_TYPE_LABELS[t]}`;
  if (s) return INSURANCE_STATUS_LABELS[s];
  if (t) return INSURANCE_TYPE_LABELS[t];
  return INSURANCE_NOT_SET_LABEL;
}

export const INSURANCE_STATUS_ERROR = 'Use "active", "pending", "inactive", or null.';
export const INSURANCE_TYPE_ERROR = 'Use "liability_only", "full_coverage", or null.';

/**
 * Parse one insurance field from a request body. undefined = key absent (leave unchanged on PATCH);
 * null, "" or blank = clear to null; otherwise one of the allowed values. Anything else is invalid.
 */
export function parseInsuranceStatus(value: unknown): { ok: true; value: InsuranceStatus | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "") return { ok: true, value: null };
    if (isInsuranceStatus(text)) return { ok: true, value: text };
  }
  return { ok: false };
}

export function parseInsuranceType(value: unknown): { ok: true; value: InsuranceType | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "") return { ok: true, value: null };
    if (isInsuranceType(text)) return { ok: true, value: text };
  }
  return { ok: false };
}

/** Insurance fields present in a body. Absent keys are left out, so PATCH can tell "unchanged" from "clear". */
export type InsurancePatch = {
  insuranceStatus?: InsuranceStatus | null;
  insuranceType?: InsuranceType | null;
};

/**
 * Read insuranceStatus / insuranceType from a request body into `fields` errors. Only keys present in the
 * body are returned. Non-object bodies are ignored (the caller's own parser reports them).
 */
export function readInsurancePatch(body: unknown, fields: Record<string, string>): InsurancePatch {
  const out: InsurancePatch = {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) return out;
  const record = body as Record<string, unknown>;
  if ("insuranceStatus" in record) {
    const parsed = parseInsuranceStatus(record.insuranceStatus);
    if (parsed.ok) out.insuranceStatus = parsed.value;
    else fields.insuranceStatus = INSURANCE_STATUS_ERROR;
  }
  if ("insuranceType" in record) {
    const parsed = parseInsuranceType(record.insuranceType);
    if (parsed.ok) out.insuranceType = parsed.value;
    else fields.insuranceType = INSURANCE_TYPE_ERROR;
  }
  return out;
}

export function hasInsurancePatch(patch: InsurancePatch): boolean {
  return "insuranceStatus" in patch || "insuranceType" in patch;
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

export function isMissingInsuranceColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:\s*(?:[a-z_]+\.)?insurance_(?:status|type)|has no column named insurance_(?:status|type)/i.test(message);
}

const NONE: CarInsurance = { insuranceStatus: null, insuranceType: null };

/** Insurance for the given car ids (every car when ids is omitted). Empty map before 0047. */
export async function carInsuranceMap(db: PortalD1, ids?: readonly number[]): Promise<Map<number, CarInsurance>> {
  const map = new Map<number, CarInsurance>();
  if (ids && ids.length === 0) return map;
  const unique = ids ? [...new Set(ids.map(Number))] : null;
  try {
    const sql = unique
      ? `SELECT id, insurance_status, insurance_type FROM cars WHERE id IN (${unique.map(() => "?").join(", ")})`
      : `SELECT id, insurance_status, insurance_type FROM cars`;
    const statement = db.prepare(sql);
    const result = await (unique ? statement.bind(...unique) : statement.bind()).all<{
      id: number;
      insurance_status: string | null;
      insurance_type: string | null;
    }>();
    for (const row of result.results) {
      map.set(Number(row.id), {
        insuranceStatus: insuranceStatusOf(row.insurance_status),
        insuranceType: insuranceTypeOf(row.insurance_type),
      });
    }
  } catch (error) {
    if (!isMissingInsuranceColumn(error)) throw error;
  }
  return map;
}

/** Add insuranceStatus / insuranceType to car payloads keyed by `id`. */
export async function withCarInsurance<T extends { id: number }>(
  db: PortalD1,
  cars: T[]
): Promise<(T & CarInsurance)[]> {
  const map = await carInsuranceMap(
    db,
    cars.map((car) => Number(car.id))
  );
  return cars.map((car) => ({ ...car, ...(map.get(Number(car.id)) ?? NONE) }));
}

export async function withOneCarInsurance<T extends { id: number }>(db: PortalD1, car: T): Promise<T & CarInsurance> {
  return (await withCarInsurance(db, [car]))[0];
}

/** Add insuranceStatus / insuranceType to rows keyed by `carId` (analytics and fleet statement rows). */
export async function withCarIdInsurance<T extends { carId: number }>(
  db: PortalD1,
  rows: T[]
): Promise<(T & CarInsurance)[]> {
  const map = await carInsuranceMap(
    db,
    rows.map((row) => Number(row.carId))
  );
  return rows.map((row) => ({ ...row, ...(map.get(Number(row.carId)) ?? NONE) }));
}

/**
 * Set the insurance fields present in `patch` on one car. Fields not in the patch stay as they are.
 * Returns "migration_pending" when 0047 is not applied and the patch sets a non-null value; clearing to
 * null before 0047 is a no-op (everything is already null).
 */
export async function setCarInsurance(
  db: PortalD1,
  carId: number,
  patch: InsurancePatch
): Promise<"ok" | "migration_pending"> {
  const sets: string[] = [];
  const values: (string | null)[] = [];
  if ("insuranceStatus" in patch) {
    sets.push("insurance_status = ?");
    values.push(patch.insuranceStatus ?? null);
  }
  if ("insuranceType" in patch) {
    sets.push("insurance_type = ?");
    values.push(patch.insuranceType ?? null);
  }
  if (sets.length === 0) return "ok";
  try {
    await db
      .prepare(`UPDATE cars SET ${sets.join(", ")} WHERE id = ?`)
      .bind(...values, carId)
      .run();
    return "ok";
  } catch (error) {
    if (!isMissingInsuranceColumn(error)) throw error;
    return values.some((value) => value !== null) ? "migration_pending" : "ok";
  }
}

/** True when 0047 is applied (insurance columns exist). */
export async function insuranceColumnsReady(db: PortalD1): Promise<boolean> {
  try {
    await db.prepare(`SELECT insurance_status, insurance_type FROM cars LIMIT 1`).bind().all();
    return true;
  } catch (error) {
    if (isMissingInsuranceColumn(error)) return false;
    throw error;
  }
}

/** True when the patch would store a non-null insurance value. */
export function setsInsuranceValue(patch: InsurancePatch): boolean {
  return (patch.insuranceStatus ?? null) !== null || (patch.insuranceType ?? null) !== null;
}
