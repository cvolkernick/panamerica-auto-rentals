/**
 * Owner repayments (car history 0022, Chris 2026-12-06 3:39 PM ET). There are no waivers, no "shortfall
 * settled" path and no override: a negative owner balance clears only when the owner pays it back, and that
 * payment is recorded here as one audited, append-only entry ("owner repayment received").
 *
 *   GET  /api/portal/admin/owners/:id/repayments                 the owner's entries, oldest first
 *   POST /api/portal/admin/owners/:id/repayments                 record a repayment received
 *   POST /api/portal/admin/owners/:id/repayments/:rid/reverse    a correction: a new negative entry
 *
 * Admin only (the caller is routeAdmin). Entries are never edited or deleted (0022 triggers raise
 * repayment_is_permanent); a mistake is corrected by a reversing entry, itself admin-only and audited. The
 * method note is free text with no account numbers (the schema refuses any run of 5+ digits). A receipt is
 * an optional expense_files row (R2). Repayments count in the owner's pooled balance (fleet-summary.ts), so a
 * transfer or retirement stays blocked until that balance is $0.
 */
import type { PortalD1 } from "./d1";
import { guardConflictCode, isMissingHistoryTable } from "./car-history";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";

export const REPAYMENT_NOTE_MAX = 120;

export type RepaymentRow = {
  id: number;
  owner_id: number;
  car_id: number | null;
  received_date: string;
  amount_cents: number;
  reverses_id: number | null;
  method_note: string;
  file_id: number | null;
  recorded_by: number;
  created_at: string;
};

const SELECT = `SELECT id, owner_id, car_id, received_date, amount_cents, reverses_id, method_note, file_id,
                       recorded_by, created_at
                  FROM owner_repayments`;

/** The owner's entries, oldest first; null before migration 0022. */
export async function listOwnerRepayments(db: PortalD1, ownerId: number): Promise<RepaymentRow[] | null> {
  try {
    const result = await db
      .prepare(`${SELECT} WHERE owner_id = ? ORDER BY received_date, id`)
      .bind(ownerId)
      .all<RepaymentRow>();
    return result.results;
  } catch (error) {
    if (isMissingRepaymentsTable(error)) return null;
    throw error;
  }
}

export function isMissingRepaymentsTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*owner_repayments/i.test(message) || isMissingHistoryTable(error);
}

/** The balance input (fleet-summary.ts FleetRepaymentInput). */
export function repaymentInputs(rows: RepaymentRow[] | null) {
  return (rows ?? []).map((row) => ({
    id: Number(row.id),
    receivedDate: row.received_date,
    amountCents: Number(row.amount_cents),
  }));
}

/** Ledger line for owner and admin views. No recorded_by (an internal id) on owner views. */
export function repaymentJson(row: RepaymentRow, reversedIds: Set<number>, admin = false) {
  return {
    id: Number(row.id),
    kind: row.reverses_id === null ? "owner_repayment_received" : "owner_repayment_reversal",
    receivedDate: row.received_date,
    amountCents: Number(row.amount_cents),
    carId: row.car_id === null ? null : Number(row.car_id),
    methodNote: row.method_note,
    reversesId: row.reverses_id === null ? null : Number(row.reverses_id),
    reversed: reversedIds.has(Number(row.id)),
    hasReceipt: row.file_id !== null,
    ...(admin ? { fileId: row.file_id === null ? null : Number(row.file_id), recordedBy: Number(row.recorded_by), createdAt: row.created_at } : {}),
  };
}

export function repaymentLines(rows: RepaymentRow[], admin = false) {
  const reversed = new Set(rows.filter((r) => r.reverses_id !== null).map((r) => Number(r.reverses_id)));
  return rows.map((row) => repaymentJson(row, reversed, admin));
}

type Fields = Record<string, string>;

function isRealDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function parseNote(value: unknown, fields: Fields): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    fields.methodNote = "Say how it was paid (for example: Zelle, check, cash). Required.";
    return;
  }
  const note = value.trim();
  if (note.length > REPAYMENT_NOTE_MAX) {
    fields.methodNote = `Keep the note to ${REPAYMENT_NOTE_MAX} characters.`;
    return;
  }
  if (/\d{5,}/.test(note)) {
    fields.methodNote = "Leave out account or card numbers (no runs of 5 or more digits).";
    return;
  }
  return note;
}

function parseOptionalId(value: unknown, key: string, fields: Fields): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fields[key] = "Use a positive id or leave it out.";
    return;
  }
  return value;
}

function parseReceived(value: unknown, fields: Fields, today: string): string | undefined {
  if (!isRealDate(value)) {
    fields.receivedDate = "Use the date it was received, as YYYY-MM-DD.";
    return;
  }
  if (value > today) {
    fields.receivedDate = "A repayment cannot be dated in the future.";
    return;
  }
  return value;
}

export type RepaymentCreate = {
  amountCents: number;
  receivedDate: string;
  methodNote: string;
  fileId: number | null;
  carId: number | null;
};

export function parseRepaymentCreate(body: unknown, today: string): { ok: true; value: RepaymentCreate } | { ok: false; fields: Fields } {
  const fields: Fields = {};
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const amount = input.amountCents;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    fields.amountCents = "Enter the amount received, in cents, greater than zero.";
  }
  const receivedDate = parseReceived(input.receivedDate, fields, today);
  const methodNote = parseNote(input.methodNote, fields);
  const fileId = parseOptionalId(input.fileId, "fileId", fields);
  const carId = parseOptionalId(input.carId, "carId", fields);
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return {
    ok: true,
    value: {
      amountCents: amount as number,
      receivedDate: receivedDate!,
      methodNote: methodNote!,
      fileId: fileId ?? null,
      carId: carId ?? null,
    },
  };
}

function conflict(reason: string): Response {
  return json({ error: "conflict", reason }, 409);
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

async function ownerExists(db: PortalD1, ownerId: number): Promise<boolean> {
  return (await db.prepare(`SELECT id FROM owners WHERE id = ?`).bind(ownerId).first<{ id: number }>()) !== null;
}

async function getRepayment(db: PortalD1, ownerId: number, id: number): Promise<RepaymentRow | null> {
  return db.prepare(`${SELECT} WHERE id = ? AND owner_id = ?`).bind(id, ownerId).first<RepaymentRow>();
}

function writeError(error: unknown): Response | null {
  const code = guardConflictCode(error);
  if (code) return conflict(code);
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed:\s*owner_repayments\.reverses_id/i.test(message)) return conflict("already_reversed");
  if (/FOREIGN KEY constraint failed/i.test(message)) return validationError({ fileId: "Unknown receipt or car." });
  if (/CHECK constraint failed/i.test(message)) return validationError({ body: "This entry is not valid." });
  if (isMissingRepaymentsTable(error)) return conflict("migration_pending");
  return null;
}

/** Admin routes. The caller (routeAdmin) has already required an admin session. */
export async function routeOwnerRepayments(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  const match = path.match(/^\/api\/portal\/admin\/owners\/([1-9]\d*)\/repayments(?:\/([1-9]\d*)\/reverse)?$/);
  if (!match) return null;
  const ownerId = parsePathId(match[1]);
  if (ownerId === null || !(await ownerExists(db, ownerId))) return json({ error: "not_found" }, 404);
  const today = todayEastern();

  if (!match[2]) {
    if (method === "GET") {
      const rows = await listOwnerRepayments(db, ownerId);
      if (rows === null) return conflict("migration_pending");
      return json({
        repayments: repaymentLines(rows, true),
        totalCents: rows.reduce((sum, row) => sum + Number(row.amount_cents), 0),
      });
    }
    if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseRepaymentCreate(body.value, today);
    if (!parsed.ok) return validationError(parsed.fields);
    const value = parsed.value;
    if (value.carId !== null) {
      // A repayment tied to a car must be on a car this owner holds or held.
      const held = await db
        .prepare(`SELECT 1 AS ok FROM car_assignment_history WHERE car_id = ? AND owner_id = ? LIMIT 1`)
        .bind(value.carId, ownerId)
        .first<{ ok: number }>()
        .catch((error: unknown) => {
          if (isMissingRepaymentsTable(error)) return null;
          throw error;
        });
      if (!held) return validationError({ carId: "That car was never this owner's." });
    }
    try {
      const result = await db
        .prepare(
          `INSERT INTO owner_repayments (owner_id, car_id, received_date, amount_cents, method_note, file_id, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(ownerId, value.carId, value.receivedDate, value.amountCents, value.methodNote, value.fileId, actorId)
        .run();
      const row = await getRepayment(db, ownerId, Number(result.meta.last_row_id));
      return json({ repayment: row ? repaymentLines([row], true)[0] : null }, 201);
    } catch (error) {
      const mapped = writeError(error);
      if (mapped) return mapped;
      throw error;
    }
  }

  if (method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  const originalId = parsePathId(match[2]);
  if (originalId === null) return json({ error: "not_found" }, 404);
  const original = await getRepayment(db, ownerId, originalId).catch((error: unknown) => {
    if (isMissingRepaymentsTable(error)) return "missing" as const;
    throw error;
  });
  if (original === "missing") return conflict("migration_pending");
  if (!original) return json({ error: "not_found" }, 404);
  if (original.reverses_id !== null) return conflict("cannot_reverse_a_reversal");
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const input = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : {};
  const fields: Fields = {};
  const methodNote = parseNote(input.methodNote, fields);
  const receivedDate = input.receivedDate === undefined ? today : parseReceived(input.receivedDate, fields, today);
  if (Object.keys(fields).length > 0) return validationError(fields);
  try {
    const result = await db
      .prepare(
        `INSERT INTO owner_repayments (owner_id, car_id, received_date, amount_cents, reverses_id, method_note, recorded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(ownerId, original.car_id, receivedDate, -Number(original.amount_cents), originalId, methodNote, actorId)
      .run();
    const rows = (await listOwnerRepayments(db, ownerId)) ?? [];
    const line = repaymentLines(rows, true).find((r) => r.id === Number(result.meta.last_row_id)) ?? null;
    return json({ repayment: line }, 201);
  } catch (error) {
    const mapped = writeError(error);
    if (mapped) return mapped;
    throw error;
  }
}
