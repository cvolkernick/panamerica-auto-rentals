/**
 * Team payout-token routes (Naka, the treasury agent):
 *
 *   GET  /api/portal/team/owners/:id/fleet-statement[?month=YYYY-MM]
 *   POST /api/portal/team/owners/:id/payouts
 *
 * Only the payout token (PORTAL_TEAM_PAYOUT_TOKEN) and the ops payout token (PORTAL_TEAM_OPS_PAYOUT_TOKEN) reach
 * these. The payout token works only for the owner ids in team-payout-scope.ts; every other owner id answers 404
 * not_found, the same as an owner that does not exist. The ops payout token works for any owner row in D1 (the
 * owners table has no status column, so "active" means the row exists; an owner with no cars still cannot take a
 * payout, see postPayout) and answers 404 not_found for an id with no owner row. Both tokens share every
 * validation and guard below.
 * The POST mirrors the admin owner-payout route (same validation, same anchor car, same ledger effect through
 * the same statement code) and adds a required, unique `reference` (the X Money transaction id). The amount is
 * capped at the owner's current amountDueCents for the period month (422 amount_exceeds_due); zero or less is
 * 422 invalid_amount. The payout and
 * its team_write_log row (action owner_payout.create) are written in one D1 batch.
 */
import { getOwnerById, listOwnedCars, type CarRow } from "./db";
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { currentMonthEastern, todayEastern } from "./ledger";
import { payoutAnchorCar, payoutLedgerStartErrors } from "./owner-payouts";
import { fleetStatement, ownerPayoutJson } from "./statement-store";
import { teamPayoutOwnerAllowed } from "./team-payout-scope";
import { runLogged, teamActorId, writeLogStatement } from "./team-store";
import { parseLedgerMonth, parsePayoutCreate, type FieldErrors } from "./validate";
import { w9HoldForOwnerPayout, w9RequiredResponse, w9TeamFieldsForOwner } from "./w9-gate";

export const PAYOUT_REFERENCE_MAX = 256;
const REFERENCE_CHARS = /^[\x21-\x7E]+$/;
const OWNER_ROUTE = /^\/owners\/([1-9]\d*)\/(fleet-statement|payouts)$/;
const POST_KEYS = ["periodMonth", "paidDate", "amountCents", "note", "reference"];

export function isOwnerPath(rest: string): boolean {
  return rest === "/owners" || rest.startsWith("/owners/");
}

/** Method and path the payout token may call, besides GET /whoami. Anything else is refused before D1. */
export function payoutTokenAllows(method: string, rest: string): boolean {
  const match = OWNER_ROUTE.exec(rest);
  if (!match) return false;
  return (match[2] === "fleet-statement" && method === "GET") || (match[2] === "payouts" && method === "POST");
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

/**
 * The X Money transaction id. Printable ASCII with no spaces, 1 to 256 characters. None of the 80-character or
 * digit-run limits that the payout note has: those exist to keep account numbers out of a note, and a
 * transaction id is the opposite of that.
 */
export function parsePayoutReference(value: unknown, fields: FieldErrors): string | undefined {
  if (typeof value !== "string") {
    fields.reference = "Send the X Money transaction id as text.";
    return;
  }
  const text = value.trim();
  if (!text || text.length > PAYOUT_REFERENCE_MAX || !REFERENCE_CHARS.test(text)) {
    fields.reference = `Use 1 to ${PAYOUT_REFERENCE_MAX} printable characters with no spaces.`;
    return;
  }
  return text;
}


/**
 * amountCents as a number when the body carries a plain number or a numeric string, else null. Used to answer
 * 422 invalid_amount for zero and below before the admin parser turns it into a generic 400.
 */
function numericAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return null;
}

function invalidAmount(): Response {
  return json(
    { error: "invalid_amount", reason: "A payout must be a positive whole number of cents. Nothing was saved." },
    422
  );
}

/**
 * The owner's current amount due for periodMonth, computed by the same fleetStatement() the GET route and the
 * admin statement use: net to date, minus payouts through the month, plus owner repayments, floored at zero.
 */
async function currentAmountDue(db: PortalD1, cars: CarRow[], ownerId: number, periodMonth: string): Promise<number> {
  const data = await fleetStatement(db, cars, periodMonth, currentMonthEastern(), ownerId);
  return data.amountDueCents;
}

function amountExceedsDue(amountCents: number, amountDueCents: number): Response {
  return json(
    {
      error: "amount_exceeds_due",
      reason: "The payout is more than this owner is currently owed for that month. Nothing was saved.",
      amountCents,
      amountDueCents,
    },
    422
  );
}

function isMissingReferenceColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:?\s*(payouts\.)?reference/i.test(message) || /has no column named reference/i.test(message);
}

function migrationPending(): Response {
  return json({ error: "migration_pending", reason: "Migration 0030 is not applied yet. Nothing was saved." }, 409);
}

async function referenceMap(db: PortalD1, ownerId: number): Promise<Map<number, string>> {
  try {
    const rows = (
      await db
        .prepare(`SELECT id, reference FROM payouts WHERE owner_id = ? AND reference IS NOT NULL`)
        .bind(ownerId)
        .all<{ id: number; reference: string }>()
    ).results;
    return new Map(rows.map((row) => [Number(row.id), row.reference]));
  } catch (error) {
    if (isMissingReferenceColumn(error)) return new Map();
    throw error;
  }
}

async function getStatement(request: Request, db: PortalD1, ownerId: number, cars: CarRow[]): Promise<Response> {
  const month = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
  if (!month.ok) return validationError(month.fields);
  const current = currentMonthEastern();
  const data = await fleetStatement(db, cars, month.value ?? current, current, ownerId);
  const references = await referenceMap(db, ownerId);
  return json({
    ownerId,
    month: data.month,
    as_of: todayEastern(),
    currentMonth: data.currentMonth,
    open: data.open,
    amountDueCents: data.amountDueCents,
    balanceCents: data.balanceCents,
    netToDateCents: data.totals.netToDateCents,
    payoutsThroughMonthCents: data.payouts.throughMonthCents,
    payoutsThisMonthCents: data.payouts.thisMonthCents,
    ...(data.repayments ? { repaymentsThroughMonthCents: data.repayments.throughMonthCents } : {}),
    payouts: data.payouts.all.map((payout) => ({ ...payout, reference: references.get(payout.id) ?? null })),
    ...(await w9TeamFieldsForOwner(db, ownerId)),
  });
}

async function postPayout(
  request: Request,
  db: PortalD1,
  ownerId: number,
  cars: CarRow[],
  agent: string
): Promise<Response> {
  if (cars.length === 0) return validationError({ body: "This owner has no cars to record a payout against." });
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const raw = body.value;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return validationError({ body: "Expected an object." });
  const fields: FieldErrors = {};
  for (const key of Object.keys(raw)) {
    if (!POST_KEYS.includes(key)) fields[key] = "Not a field a payout takes.";
  }
  const record = raw as Record<string, unknown>;
  const reference = parsePayoutReference(record.reference, fields);
  const amount = numericAmount(record.amountCents);
  if (amount !== null && amount <= 0) return invalidAmount();
  const parsed = parsePayoutCreate(raw, currentMonthEastern());
  if (!parsed.ok) Object.assign(fields, parsed.fields);
  if (Object.keys(fields).length > 0 || !parsed.ok || reference === undefined) return validationError(fields);

  const ledgerErrors = await payoutLedgerStartErrors(db, cars, parsed.value);
  if (ledgerErrors) return validationError(ledgerErrors);

  // Clean answer for a plain duplicate. The unique index below is what actually guarantees it.
  try {
    const existing = await db
      .prepare(`SELECT id, owner_id FROM payouts WHERE reference = ?`)
      .bind(reference)
      .first<{ id: number; owner_id: number | null }>();
    if (existing) return duplicate(existing.owner_id === ownerId ? Number(existing.id) : null);
  } catch (error) {
    if (isMissingReferenceColumn(error)) return migrationPending();
    throw error;
  }

  // Cap (Grok gate on #121): never record more than the owner is currently owed for the payout's period month.
  // Checked after the duplicate-reference check, so a retry of a payout that already landed is still the plain 409.
  const dueCents = await currentAmountDue(db, cars, ownerId, parsed.value.periodMonth);
  if (parsed.value.amountCents > dueCents) return amountExceedsDue(parsed.value.amountCents, dueCents);

  const hold = await w9HoldForOwnerPayout(db, ownerId, parsed.value.paidDate, parsed.value.amountCents);
  if (hold.blocked) return w9RequiredResponse(hold);

  const actorId = await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  const anchor = payoutAnchorCar(cars);
  const payout = parsed.value;
  let ids: number[];
  try {
    ids = await runLogged(
      db,
      db
        .prepare(
          `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by, owner_id, reference)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(Number(anchor.id), payout.periodMonth, payout.paidDate, payout.amountCents, payout.note, actorId, ownerId, reference),
      writeLogStatement(db, {
        agentName: agent,
        action: "owner_payout.create",
        carId: Number(anchor.id),
        entityId: "last_insert",
        before: null,
        after: { ownerId, ...payout, reference },
      })
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isMissingReferenceColumn(error)) return migrationPending();
    if (/UNIQUE constraint failed:.*reference/i.test(message)) return duplicate(null);
    if (/period_closed/.test(message)) return json({ error: "conflict", reason: "period_closed" }, 409);
    if (/CHECK constraint failed/i.test(message)) return validationError({ body: "That payout is not valid." });
    if (/FOREIGN KEY constraint failed/i.test(message)) return notFound();
    throw error;
  }
  const payoutId = ids[0];
  const row = await db
    .prepare(
      `SELECT id, car_id, period_month, paid_date, amount_cents, note, created_at, created_by
       FROM payouts WHERE id = ? AND owner_id = ?`
    )
    .bind(payoutId, ownerId)
    .first<Parameters<typeof ownerPayoutJson>[0]>();
  if (!row) return json({ error: "server_error" }, 500);
  return json({ payout: { ...ownerPayoutJson(row), reference }, writeLogId: ids[1] }, 201);
}

function duplicate(existingPayoutId: number | null): Response {
  return json(
    {
      error: "conflict",
      reason: "duplicate_reference",
      detail: "A payout with this reference already exists. Nothing was saved.",
      ...(existingPayoutId !== null ? { existingPayoutId } : {}),
    },
    409
  );
}

/** Caller has already authorized the payout or ops payout token and the method/path; this checks the owner and runs the route. */
export async function handleTeamOwnerRoute(
  request: Request,
  db: PortalD1,
  rest: string,
  agent: string,
  anyOwner = false
): Promise<Response> {
  const match = OWNER_ROUTE.exec(rest);
  if (!match) return notFound();
  const ownerId = Number(match[1]);
  if (!Number.isSafeInteger(ownerId)) return notFound();
  // Ops payout token: any owner row. Payout token: the checked-in allow-list only.
  if (!anyOwner && !teamPayoutOwnerAllowed(ownerId)) return notFound();
  if (!(await getOwnerById(db, ownerId))) return notFound();
  const cars = await listOwnedCars(db, ownerId);
  if (match[2] === "fleet-statement") return getStatement(request, db, ownerId, cars);
  return postPayout(request, db, ownerId, cars, agent);
}
