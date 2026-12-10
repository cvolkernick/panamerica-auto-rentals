/**
 * Renter charges ledger (migration 0031): incidental charges billed to renters (tolls, fuel, fees, damage) and
 * every card attempt for them. Admin-only in the portal (/admin/renter-charges/); Helm writes through the team
 * connector with the full team token (team.ts refuses every other token). Owners and managers never reach it.
 *
 * Status model (decided in the PR, docs/renter-charges.md):
 *   open    money still due: no attempt yet, or a partial payment, or the latest attempt succeeded but did not
 *           cover the total.
 *   paid    successful attempts add up to the total (amount + tax).
 *   failed  money still due and the latest attempt was declined or errored.
 *   waived  set by hand. No attempts are accepted on a waived charge; reopening sets it back to open/failed/paid
 *           from its attempts.
 * open, paid and failed are derived from the attempts on every attempt write; only waived (and reopen) is set
 * directly. A successful attempt may not exceed the balance still due.
 *
 * Card data: an attempt stores the brand and the last 4 digits only. Every text field, and every string inside
 * the evidence JSON, is refused when it holds 13 to 19 digits in a row (spaces or dashes between digits allowed):
 * that looks like a full card number (PAN). One exemption: the top-level evidence key "sunpass_txn_id" (see
 * SUNPASS_TXN_ID_KEY).
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import type { FieldErrors } from "./validate";

export const RENTER_CHARGE_PLATFORMS = ["wheelbase", "turo", "direct"] as const;
export const RENTER_CHARGE_TYPES = ["toll", "fuel", "fee", "damage", "other"] as const;
export const RENTER_CHARGE_STATUSES = ["open", "paid", "waived", "failed"] as const;
export const CARD_BRANDS = ["visa", "mastercard", "amex", "discover", "other"] as const;
export const ATTEMPT_RESULTS = ["success", "declined", "error"] as const;
export const RENTER_CHARGE_MAX_CENTS = 5_000_000;
export const EVIDENCE_MAX_CHARS = 8000;
const LIST_LIMIT = 500;

export type RenterChargePlatform = (typeof RENTER_CHARGE_PLATFORMS)[number];
export type RenterChargeType = (typeof RENTER_CHARGE_TYPES)[number];
export type RenterChargeStatus = (typeof RENTER_CHARGE_STATUSES)[number];
export type CardBrand = (typeof CARD_BRANDS)[number];
export type AttemptResult = (typeof ATTEMPT_RESULTS)[number];

/** 13 to 19 digits, optionally separated by single spaces or dashes: looks like a full card number. */
const PAN_LIKE = /(?:\d[ -]?){12,18}\d/;

export function looksLikePan(value: string): boolean {
  return PAN_LIKE.test(value);
}

/** True when any string anywhere in the value (object keys too) looks like a PAN. */
export function containsPan(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return looksLikePan(value);
  if (typeof value === "number") return Number.isInteger(value) && looksLikePan(String(Math.abs(value)));
  if (Array.isArray(value)) return value.some((item) => containsPan(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(
      ([key, item]) => looksLikePan(key) || containsPan(item, depth + 1)
    );
  }
  return false;
}

const PAN_MESSAGE = "This looks like a full card number. Store the card brand and last 4 digits only.";

/**
 * The one exemption from the card-number guard (Grok gate, 2026-12-09): a SunPass transaction id can be 13+ digits,
 * so it may be stored in the evidence under the top-level key "sunpass_txn_id" only. Format: a string of 1 to 24
 * ASCII digits, or a non-empty list of such strings (one per toll). Numbers, spaces, dashes, letters, empty lists
 * and nested objects are refused. The same key nested deeper in the evidence, any other evidence key, and every
 * other field keep the 13 to 19 digit guard.
 */
export const SUNPASS_TXN_ID_KEY = "sunpass_txn_id";
export const SUNPASS_TXN_ID_MAX_DIGITS = 24;
const SUNPASS_TXN_ID = /^\d{1,24}$/;
const SUNPASS_TXN_ID_MESSAGE =
  "Use the SunPass transaction id as text with digits only (1 to " + SUNPASS_TXN_ID_MAX_DIGITS + " digits), or a list of them.";

export function isSunpassTxnId(value: unknown): boolean {
  if (typeof value === "string") return SUNPASS_TXN_ID.test(value);
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => typeof item === "string" && SUNPASS_TXN_ID.test(item));
  }
  return false;
}

/**
 * Card-number check for the evidence object: like containsPan, except the value of the top-level
 * "sunpass_txn_id" key (its format is checked by isSunpassTxnId). The key name itself is still checked.
 */
export function evidenceContainsPan(evidence: Record<string, unknown>): boolean {
  return Object.entries(evidence).some(([key, item]) => {
    if (looksLikePan(key)) return true;
    if (key === SUNPASS_TXN_ID_KEY) return false;
    return containsPan(item);
  });
}

/** Card-number check for a whole charge body, with the same top-level evidence.sunpass_txn_id exemption. */
export function chargeBodyContainsPan(body: Record<string, unknown>): boolean {
  return Object.entries(body).some(([key, item]) => {
    if (looksLikePan(key)) return true;
    if (key === "evidence" && isRecord(item)) return evidenceContainsPan(item);
    return containsPan(item);
  });
}

export type ChargeWrite = {
  renter: string;
  platform: RenterChargePlatform;
  bookingId: string | null;
  carId: number;
  type: RenterChargeType;
  description: string;
  amountCents: number;
  taxCents: number;
  evidence: Record<string, unknown> | null;
};

export type AttemptWrite = {
  attemptedAt: string;
  cardBrand: CardBrand;
  cardLast4: string;
  amountCents: number;
  result: AttemptResult;
  error: string | null;
};

export type StatusWrite = { status: "waived" | "open"; note: string | null };

export type ChargeFilters = {
  renter?: string;
  carId?: number;
  booking?: string;
  platform?: RenterChargePlatform;
  status?: RenterChargeStatus;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, field: string, max: number, fields: FieldErrors, required: boolean): string | null | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    if (required) {
      fields[field] = "Required.";
      return undefined;
    }
    return null;
  }
  if (typeof value !== "string") {
    fields[field] = "Use text.";
    return undefined;
  }
  const clean = value.trim().replace(/\s+/g, " ");
  if (/[\u0000-\u001F\u007F]/.test(clean)) {
    fields[field] = "Remove control characters.";
    return undefined;
  }
  if (clean.length > max) {
    fields[field] = "At most " + max + " characters.";
    return undefined;
  }
  if (looksLikePan(clean)) {
    fields[field] = PAN_MESSAGE;
    return undefined;
  }
  return clean;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fields: FieldErrors): T | undefined {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (typeof raw === "string" && (allowed as readonly string[]).includes(raw)) return raw as T;
  fields[field] = "Use one of: " + allowed.join(", ") + ".";
  return undefined;
}

function cents(value: unknown, field: string, fields: FieldErrors, allowZero: boolean): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || (!allowZero && value === 0)) {
    fields[field] = allowZero ? "Enter zero or a positive whole number of cents." : "Enter a positive whole number of cents.";
    return undefined;
  }
  if (value > RENTER_CHARGE_MAX_CENTS) {
    fields[field] = "At most " + RENTER_CHARGE_MAX_CENTS + " cents.";
    return undefined;
  }
  return value;
}

function evidenceValue(value: unknown, fields: FieldErrors): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    fields.evidence = "Evidence must be a JSON object.";
    return undefined;
  }
  const serialized = JSON.stringify(value);
  if (serialized.length > EVIDENCE_MAX_CHARS) {
    fields.evidence = "Evidence is at most " + EVIDENCE_MAX_CHARS + " characters of JSON.";
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(value, SUNPASS_TXN_ID_KEY) && !isSunpassTxnId(value[SUNPASS_TXN_ID_KEY])) {
    fields["evidence." + SUNPASS_TXN_ID_KEY] = SUNPASS_TXN_ID_MESSAGE;
    return undefined;
  }
  if (evidenceContainsPan(value)) {
    fields.evidence = PAN_MESSAGE;
    return undefined;
  }
  return value;
}

const CHARGE_FIELDS = ["renter", "platform", "bookingId", "carId", "type", "description", "amountCents", "taxCents", "evidence"];

export function parseChargeCreate(body: unknown): { ok: true; value: ChargeWrite } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) if (!CHARGE_FIELDS.includes(key)) fields[key] = "Not a renter charge field.";
  // Unknown fields could smuggle a card number past the named checks: refuse a PAN anywhere in the body.
  if (chargeBodyContainsPan(body) && Object.keys(fields).length === 0) fields.body = PAN_MESSAGE;
  const renter = text(body.renter, "renter", 120, fields, true);
  const platform = oneOf(body.platform, RENTER_CHARGE_PLATFORMS, "platform", fields);
  const bookingId = text(body.bookingId, "bookingId", 64, fields, false);
  if (bookingId && !/^[\x21-\x7E]{1,64}$/.test(bookingId)) fields.bookingId = "Use the booking id as printed, without spaces.";
  if (platform && platform !== "direct" && bookingId === null) fields.bookingId = "Wheelbase and Turo charges need the booking id.";
  const carId = typeof body.carId === "number" && Number.isSafeInteger(body.carId) && body.carId > 0 ? body.carId : undefined;
  if (carId === undefined) fields.carId = "Use a car id.";
  const type = oneOf(body.type, RENTER_CHARGE_TYPES, "type", fields);
  const description = text(body.description, "description", 500, fields, true);
  const amountCents = cents(body.amountCents, "amountCents", fields, false);
  const taxCents = body.taxCents === undefined || body.taxCents === null ? 0 : cents(body.taxCents, "taxCents", fields, true);
  const evidence = evidenceValue(body.evidence, fields);
  if (
    Object.keys(fields).length > 0 ||
    !renter || !platform || bookingId === undefined || carId === undefined || !type || !description ||
    amountCents === undefined || taxCents === undefined || evidence === undefined
  ) {
    return { ok: false, fields };
  }
  return { ok: true, value: { renter, platform, bookingId, carId, type, description, amountCents, taxCents, evidence } };
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Normalizes to UTC ISO with milliseconds, e.g. 2026-12-10T02:50:00.000Z. */
export function parseInstant(value: unknown): string | null {
  if (typeof value !== "string" || !ISO_INSTANT.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (date.getUTCFullYear() < 2020 || date.getUTCFullYear() > 2100) return null;
  return date.toISOString();
}

const ATTEMPT_FIELDS = ["attemptedAt", "cardBrand", "cardLast4", "amountCents", "result", "error"];

export function parseAttempt(body: unknown, now: string): { ok: true; value: AttemptWrite } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) {
    if (!ATTEMPT_FIELDS.includes(key)) fields[key] = "Not an attempt field. Only the card brand and last 4 digits are stored.";
  }
  if (containsPan(body)) fields.body = PAN_MESSAGE;
  let attemptedAt: string | null = now;
  if (body.attemptedAt !== undefined && body.attemptedAt !== null) {
    attemptedAt = parseInstant(body.attemptedAt);
    if (!attemptedAt) fields.attemptedAt = "Use an ISO time with a zone, e.g. 2026-12-09T21:50:00-05:00.";
    else if (attemptedAt > new Date(Date.parse(now) + 5 * 60_000).toISOString()) fields.attemptedAt = "That time is in the future.";
  }
  const cardBrand = oneOf(body.cardBrand, CARD_BRANDS, "cardBrand", fields);
  const last4 = typeof body.cardLast4 === "string" ? body.cardLast4.trim() : typeof body.cardLast4 === "number" ? "" : "";
  if (!/^\d{4}$/.test(last4)) fields.cardLast4 = "Use exactly the last 4 digits of the card, as text.";
  const amountCents = cents(body.amountCents, "amountCents", fields, false);
  const result = oneOf(body.result, ATTEMPT_RESULTS, "result", fields);
  const error = text(body.error, "error", 300, fields, false);
  if (Object.keys(fields).length > 0 || !attemptedAt || !cardBrand || amountCents === undefined || !result || error === undefined) {
    return { ok: false, fields };
  }
  return { ok: true, value: { attemptedAt, cardBrand, cardLast4: last4, amountCents, result, error } };
}

export function parseStatusPatch(body: unknown): { ok: true; value: StatusWrite } | { ok: false; fields: FieldErrors } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: FieldErrors = {};
  for (const key of Object.keys(body)) if (key !== "status" && key !== "note") fields[key] = "Only status and note can change.";
  let status: StatusWrite["status"] | undefined;
  if (body.status === "waived" || body.status === "open") status = body.status;
  else if (body.status === "paid" || body.status === "failed") {
    fields.status = "Paid and failed come from the card attempts. Log an attempt instead.";
  } else fields.status = "Use waived, or open to reopen a waived charge.";
  const note = text(body.note, "note", 300, fields, false);
  if (Object.keys(fields).length > 0 || !status || note === undefined) return { ok: false, fields };
  return { ok: true, value: { status, note } };
}

export type ChargeRow = {
  id: number;
  renter: string;
  platform: string;
  booking_id: string | null;
  car_id: number;
  type: string;
  description: string;
  amount_cents: number;
  tax_cents: number;
  status: string;
  status_note: string | null;
  evidence_json: string | null;
  created_by: string;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  paid_cents: number | null;
  attempt_count: number | null;
  last_attempt_at: string | null;
  car_year: number | null;
  car_make: string | null;
  car_model: string | null;
  car_plate: string | null;
};

export type AttemptRow = {
  id: number;
  charge_id: number;
  attempted_at: string;
  card_brand: string;
  card_last4: string;
  amount_cents: number;
  result: string;
  error: string | null;
  created_by: string;
  created_at: string;
};

export type RenterChargeJson = {
  id: number;
  renter: string;
  platform: string;
  bookingId: string | null;
  carId: number;
  car: { id: number; label: string; licensePlate?: string } | null;
  type: string;
  description: string;
  amountCents: number;
  taxCents: number;
  totalCents: number;
  paidCents: number;
  balanceCents: number;
  status: string;
  statusNote: string | null;
  evidence: Record<string, unknown> | null;
  attemptCount: number;
  lastAttemptAt: string | null;
  createdBy: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RenterChargeAttemptJson = {
  id: number;
  chargeId: number;
  attemptedAt: string;
  cardBrand: string;
  cardLast4: string;
  amountCents: number;
  result: string;
  error: string | null;
  createdBy: string;
  createdAt: string;
};

export type RenterChargeTotals = {
  count: number;
  totalCents: number;
  paidCents: number;
  openCents: number;
  waivedCents: number;
  byStatus: Record<RenterChargeStatus, number>;
};

function parseEvidence(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** includePlate: admin views only. The team connector gets the car id and label. */
export function chargeJson(row: ChargeRow, options: { includePlate: boolean }): RenterChargeJson {
  const total = Number(row.amount_cents) + Number(row.tax_cents);
  const paid = Number(row.paid_cents ?? 0);
  const car =
    row.car_make === null
      ? null
      : {
          id: Number(row.car_id),
          label: [row.car_year, row.car_make, row.car_model].filter((part) => part !== null && part !== "").join(" "),
          ...(options.includePlate && row.car_plate ? { licensePlate: row.car_plate } : {}),
        };
  return {
    id: Number(row.id),
    renter: row.renter,
    platform: row.platform,
    bookingId: row.booking_id,
    carId: Number(row.car_id),
    car,
    type: row.type,
    description: row.description,
    amountCents: Number(row.amount_cents),
    taxCents: Number(row.tax_cents),
    totalCents: total,
    paidCents: paid,
    balanceCents: row.status === "waived" ? 0 : Math.max(0, total - paid),
    status: row.status,
    statusNote: row.status_note,
    evidence: parseEvidence(row.evidence_json),
    attemptCount: Number(row.attempt_count ?? 0),
    lastAttemptAt: row.last_attempt_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function attemptJson(row: AttemptRow): RenterChargeAttemptJson {
  return {
    id: Number(row.id),
    chargeId: Number(row.charge_id),
    attemptedAt: row.attempted_at,
    cardBrand: row.card_brand,
    cardLast4: row.card_last4,
    amountCents: Number(row.amount_cents),
    result: row.result,
    error: row.error,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function chargeTotals(charges: readonly RenterChargeJson[]): RenterChargeTotals {
  const byStatus: Record<RenterChargeStatus, number> = { open: 0, paid: 0, waived: 0, failed: 0 };
  let totalCents = 0;
  let paidCents = 0;
  let openCents = 0;
  let waivedCents = 0;
  for (const charge of charges) {
    if ((RENTER_CHARGE_STATUSES as readonly string[]).includes(charge.status)) byStatus[charge.status as RenterChargeStatus] += 1;
    totalCents += charge.totalCents;
    paidCents += charge.paidCents;
    if (charge.status === "waived") waivedCents += Math.max(0, charge.totalCents - charge.paidCents);
    else openCents += charge.balanceCents;
  }
  return { count: charges.length, totalCents, paidCents, openCents, waivedCents, byStatus };
}

/**
 * Status from the attempts (see the file comment). attempts are in attempted_at order. A waived charge stays waived.
 */
export function deriveStatus(
  current: string,
  totalCents: number,
  attempts: readonly { amountCents: number; result: string }[]
): RenterChargeStatus {
  if (current === "waived") return "waived";
  const paid = attempts.filter((a) => a.result === "success").reduce((sum, a) => sum + a.amountCents, 0);
  if (paid >= totalCents) return "paid";
  const last = attempts[attempts.length - 1];
  if (last && last.result !== "success") return "failed";
  return "open";
}

const CHARGE_SELECT = String.raw`
  SELECT rc.*, c.year AS car_year, c.make AS car_make, c.model AS car_model, c.license_plate AS car_plate,
    (SELECT COALESCE(SUM(a.amount_cents), 0) FROM renter_charge_attempts a WHERE a.charge_id = rc.id AND a.result = 'success') AS paid_cents,
    (SELECT COUNT(*) FROM renter_charge_attempts a WHERE a.charge_id = rc.id) AS attempt_count,
    (SELECT MAX(a.attempted_at) FROM renter_charge_attempts a WHERE a.charge_id = rc.id) AS last_attempt_at
  FROM renter_charges rc LEFT JOIN cars c ON c.id = rc.car_id`;

export function isMissingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table: renter_charge/i.test(message);
}

export async function listCharges(db: PortalD1, filters: ChargeFilters): Promise<ChargeRow[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (filters.renter) {
    where.push("rc.renter LIKE ? ESCAPE '\\'");
    binds.push("%" + filters.renter.replace(/[\\%_]/g, (m) => "\\" + m) + "%");
  }
  if (filters.carId !== undefined) {
    where.push("rc.car_id = ?");
    binds.push(filters.carId);
  }
  if (filters.booking) {
    where.push("rc.booking_id = ?");
    binds.push(filters.booking);
  }
  if (filters.platform) {
    where.push("rc.platform = ?");
    binds.push(filters.platform);
  }
  if (filters.status) {
    where.push("rc.status = ?");
    binds.push(filters.status);
  }
  const sql = CHARGE_SELECT + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY rc.id DESC LIMIT " + LIST_LIMIT;
  return (await db.prepare(sql).bind(...binds).all<ChargeRow>()).results;
}

export async function getCharge(db: PortalD1, id: number): Promise<ChargeRow | null> {
  return db.prepare(CHARGE_SELECT + " WHERE rc.id = ?").bind(id).first<ChargeRow>();
}

export async function listAttempts(db: PortalD1, chargeId: number): Promise<AttemptRow[]> {
  return (
    await db
      .prepare("SELECT * FROM renter_charge_attempts WHERE charge_id = ? ORDER BY attempted_at, id")
      .bind(chargeId)
      .all<AttemptRow>()
  ).results;
}

async function runAll(db: PortalD1, statements: D1Prepared[]): Promise<{ meta?: { last_row_id?: number } }[]> {
  if (typeof db.batch === "function") return (await db.batch(statements)) as { meta?: { last_row_id?: number } }[];
  const out = [];
  for (const statement of statements) out.push(await statement.run());
  return out;
}

export async function insertCharge(db: PortalD1, charge: ChargeWrite, actor: string): Promise<number> {
  const result = await db
    .prepare(String.raw`INSERT INTO renter_charges
        (renter, platform, booking_id, car_id, type, description, amount_cents, tax_cents, evidence_json, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      charge.renter,
      charge.platform,
      charge.bookingId,
      charge.carId,
      charge.type,
      charge.description,
      charge.amountCents,
      charge.taxCents,
      charge.evidence ? JSON.stringify(charge.evidence) : null,
      actor
    )
    .run();
  return Number(result.meta.last_row_id);
}

export type AttemptOutcome =
  | { ok: true; attemptId: number }
  | { ok: false; reason: "charge_waived" | "charge_paid" | "amount_exceeds_balance"; balanceCents: number };

/** Saves the attempt and the charge's derived status together (one D1 batch). */
export async function recordAttempt(db: PortalD1, charge: ChargeRow, attempt: AttemptWrite, actor: string): Promise<AttemptOutcome> {
  const total = Number(charge.amount_cents) + Number(charge.tax_cents);
  const existing = (await listAttempts(db, Number(charge.id))).map((row) => ({
    attemptedAt: row.attempted_at,
    id: Number(row.id),
    amountCents: Number(row.amount_cents),
    result: row.result,
  }));
  const paid = existing.filter((a) => a.result === "success").reduce((sum, a) => sum + a.amountCents, 0);
  const balance = Math.max(0, total - paid);
  if (charge.status === "waived") return { ok: false, reason: "charge_waived", balanceCents: 0 };
  if (balance === 0) return { ok: false, reason: "charge_paid", balanceCents: 0 };
  if (attempt.result === "success" && attempt.amountCents > balance) {
    return { ok: false, reason: "amount_exceeds_balance", balanceCents: balance };
  }
  const ordered = [...existing, { attemptedAt: attempt.attemptedAt, id: Number.MAX_SAFE_INTEGER, amountCents: attempt.amountCents, result: attempt.result }]
    .sort((x, y) => (x.attemptedAt === y.attemptedAt ? x.id - y.id : x.attemptedAt < y.attemptedAt ? -1 : 1));
  const status = deriveStatus(charge.status, total, ordered);
  const results = await runAll(db, [
    db
      .prepare(String.raw`INSERT INTO renter_charge_attempts
          (charge_id, attempted_at, card_brand, card_last4, amount_cents, result, error, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(Number(charge.id), attempt.attemptedAt, attempt.cardBrand, attempt.cardLast4, attempt.amountCents, attempt.result, attempt.error, actor),
    db
      .prepare(String.raw`UPDATE renter_charges SET status = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`)
      .bind(status, actor, Number(charge.id)),
  ]);
  return { ok: true, attemptId: Number(results[0]?.meta?.last_row_id ?? 0) };
}

export async function setChargeStatus(db: PortalD1, charge: ChargeRow, write: StatusWrite, actor: string): Promise<void> {
  let status: RenterChargeStatus = "waived";
  if (write.status === "open") {
    const attempts = (await listAttempts(db, Number(charge.id))).map((row) => ({ amountCents: Number(row.amount_cents), result: row.result }));
    status = deriveStatus("open", Number(charge.amount_cents) + Number(charge.tax_cents), attempts);
  }
  await db
    .prepare(String.raw`UPDATE renter_charges SET status = ?, status_note = ?, updated_by = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
    .bind(status, write.note, actor, Number(charge.id))
    .run();
}

// ---------------------------------------------------------------------------------------------
// Routes, shared by the admin API (/api/portal/admin/renter-charges) and the team API (/api/portal/team/renter-charges)
// ---------------------------------------------------------------------------------------------

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function migrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending", detail: "Migration 0031 (renter charges) is not applied yet." }, 409);
}

function parseId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

export function parseChargeFilters(params: URLSearchParams): { ok: true; value: ChargeFilters } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  const value: ChargeFilters = {};
  const renter = params.get("renter")?.trim();
  if (renter) {
    if (renter.length > 120) fields.renter = "At most 120 characters.";
    else value.renter = renter;
  }
  const car = params.get("carId")?.trim();
  if (car) {
    const id = parseId(car);
    if (id === null) fields.carId = "Use a car id.";
    else value.carId = id;
  }
  const booking = params.get("booking")?.trim();
  if (booking) {
    if (booking.length > 64) fields.booking = "At most 64 characters.";
    else value.booking = booking;
  }
  const platform = params.get("platform")?.trim().toLowerCase();
  if (platform) {
    if ((RENTER_CHARGE_PLATFORMS as readonly string[]).includes(platform)) value.platform = platform as RenterChargePlatform;
    else fields.platform = "Use wheelbase, turo or direct.";
  }
  const status = params.get("status")?.trim().toLowerCase();
  if (status) {
    if ((RENTER_CHARGE_STATUSES as readonly string[]).includes(status)) value.status = status as RenterChargeStatus;
    else fields.status = "Use open, paid, waived or failed.";
  }
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, value };
}

export const RENTER_CHARGES_ADMIN_PREFIX = "/api/portal/admin/renter-charges";
export const RENTER_CHARGES_TEAM_REST = "/renter-charges";

export function isTeamRenterChargePath(rest: string): boolean {
  return rest === RENTER_CHARGES_TEAM_REST || rest.startsWith(RENTER_CHARGES_TEAM_REST + "/");
}

/**
 * rest: the part after the prefix ("", "/12" or "/12/attempts"). actor: "admin:<id>" for a session, the agent name
 * for the team connector. includePlate: admin only.
 */
export async function routeRenterCharges(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string,
  actor: string,
  options: { includePlate: boolean; now?: () => string }
): Promise<Response | null> {
  const match = /^(?:\/([1-9]\d*)(?:\/(attempts))?)?$/.exec(rest);
  if (!match) return null;
  try {
    return await routeMatched(request, db, match, method, actor, options);
  } catch (error) {
    if (isMissingTable(error)) return migrationPending();
    throw error;
  }
}

async function routeMatched(
  request: Request,
  db: PortalD1,
  match: RegExpExecArray,
  method: string,
  actor: string,
  options: { includePlate: boolean; now?: () => string }
): Promise<Response> {
  const view = (row: ChargeRow) => chargeJson(row, { includePlate: options.includePlate });
  if (!match[1]) {
    if (method === "GET") {
      const filters = parseChargeFilters(new URL(request.url).searchParams);
      if (!filters.ok) return validationError(filters.fields);
      const charges = (await listCharges(db, filters.value)).map(view);
      return json({ filters: filters.value, totals: chargeTotals(charges), charges, limit: LIST_LIMIT });
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseChargeCreate(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const car = await db.prepare("SELECT id FROM cars WHERE id = ?").bind(parsed.value.carId).first<{ id: number }>();
      if (!car) return json({ error: "car_not_found" }, 404);
      const id = await insertCharge(db, parsed.value, actor);
      const row = await getCharge(db, id);
      if (!row) return json({ error: "server_error" }, 500);
      return json({ charge: view(row), attempts: [] }, 201);
    }
    return methodNotAllowed("GET, POST");
  }
  const id = parseId(match[1]);
  if (id === null) return notFound();
  const charge = await getCharge(db, id);
  if (!charge) return notFound();

  if (match[2] === "attempts") {
    if (method === "GET") return json({ attempts: (await listAttempts(db, id)).map(attemptJson) });
    if (method !== "POST") return methodNotAllowed("GET, POST");
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseAttempt(body.value, (options.now ?? (() => new Date().toISOString()))());
    if (!parsed.ok) return validationError(parsed.fields);
    const outcome = await recordAttempt(db, charge, parsed.value, actor);
    if (!outcome.ok) {
      const status = outcome.reason === "amount_exceeds_balance" ? 422 : 409;
      return json({ error: outcome.reason === "amount_exceeds_balance" ? outcome.reason : "conflict", reason: outcome.reason, balanceCents: outcome.balanceCents }, status);
    }
    const row = await getCharge(db, id);
    if (!row) return json({ error: "server_error" }, 500);
    return json({ charge: view(row), attempts: (await listAttempts(db, id)).map(attemptJson), attemptId: outcome.attemptId }, 201);
  }

  if (method === "GET") return json({ charge: view(charge), attempts: (await listAttempts(db, id)).map(attemptJson) });
  if (method === "PATCH") {
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseStatusPatch(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    if (parsed.value.status === "open" && charge.status !== "waived") {
      return json({ error: "conflict", reason: "not_waived", detail: "Only a waived charge can be reopened." }, 409);
    }
    await setChargeStatus(db, charge, parsed.value, actor);
    const row = await getCharge(db, id);
    if (!row) return notFound();
    return json({ charge: view(row), attempts: (await listAttempts(db, id)).map(attemptJson) });
  }
  return methodNotAllowed("GET, PATCH");
}
