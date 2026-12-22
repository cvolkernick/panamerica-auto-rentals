/**
 * Team create routes (full team token only):
 *   POST /api/portal/team/owners   create an owner ({ name, email, promoStartDate?, promoFirstMonth? })
 *   POST /api/portal/team/cars     create a car ({ ownerId, year, make, model, color, licensePlate, vin })
 *
 * Both reuse the Admin UI's Add Owner / Add Car rules (parseOwnerCreate / parseCarCreate, insertOwner / insertCar,
 * duplicate email or VIN -> 409 conflict, unknown ownerId -> 400). Differences, on purpose:
 * - Unknown body keys are refused with 400 (same rule as the PR #156 owner PATCH), so storedAdmin / isAdmin,
 *   roles, password or payout fields can never be set here. New owners are never admins and get no password.
 * - Owner responses carry profile fields only (id, name, email, createdAt, promoFirstMonth, promoStartDate); car responses use the team car JSON (ownerId only, no owner name or email).
 * - promoFirstMonth omitted defaults to null (no promo), unlike admin POST /admin/owners, which defaults to the
 *   current Eastern month (Chris, 2026-12-21: late-month onboarding would cut a new owner's discount short).
 *   null or "" also means no promo.
 * - promoStartDate (0046, YYYY-MM-DD) is optional and defaults to null when omitted, null or "". When set, the
 *   rolling 30-day window [promoStartDate, promoStartDate + 30 days) governs instead of promoFirstMonth.
 *
 * Scope: only the full team token reaches these routes. Read tokens get 403 read_only_token on POST; expense
 * tokens get 403 owner_profile_scope (owners) or expense_token_scope (cars); payout and ops payout tokens are
 * refused earlier with 403 payout_token_scope.
 *
 * Audit: X-Agent-Name is required by authorize(). A car create lands in team_write_log as "car.update" with
 * before null and after { created: true, ...car } (the action CHECK has no car.create; same reuse as the photo
 * and block routes). An owner create cannot be logged without a migration (no owner action, car_id is a FK to
 * cars), same as the PR #156 rename, so no row is written and no schema changes.
 */
import {
  insuranceColumnsReady,
  setCarInsurance,
  setsInsuranceValue,
  withOneCarInsurance,
  type InsurancePatch,
} from "./car-insurance";
import { carJson, getCarById, getOwnerById, insertCar, insertOwner, promoStartDateOf, uniqueField, type OwnerRow } from "./db";
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { runLogged, writeLogStatement } from "./team-store";
import { parseCarCreate, parseOwnerCreate } from "./validate";

const OWNER_CREATE_KEYS = new Set(["name", "email", "promoFirstMonth", "promoStartDate"]);
const CAR_CREATE_KEYS = new Set([
  "ownerId",
  "year",
  "make",
  "model",
  "color",
  "licensePlate",
  "vin",
  "insuranceStatus",
  "insuranceType",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(body: unknown, allowed: Set<string>, message: string): Response | null {
  if (!isRecord(body)) return null; // the shared parser answers "Expected an object."
  const fields: Record<string, string> = {};
  for (const key of Object.keys(body)) if (!allowed.has(key)) fields[key] = message;
  return Object.keys(fields).length > 0 ? validationError(fields) : null;
}

export function createdOwnerJson(row: OwnerRow) {
  const promo = row.promo_first_month;
  return {
    id: Number(row.id),
    name: row.name,
    email: row.email.trim().toLowerCase(),
    createdAt: row.created_at,
    promoFirstMonth: typeof promo === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(promo) ? promo : null,
    promoStartDate: promoStartDateOf(row.promo_start_date),
  };
}

export async function createTeamOwner(request: Request, db: PortalD1): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const extra = unknownKeys(body.value, OWNER_CREATE_KEYS, "Only name, email, promoFirstMonth and promoStartDate can be set here.");
  if (extra) return extra;
  const parsed = parseOwnerCreate(body.value, null);
  if (!parsed.ok) return validationError(parsed.fields);
  let id: number;
  try {
    id = await insertOwner(db, { ...parsed.value, storedAdmin: false });
  } catch (error) {
    if (uniqueField(error) === "email") {
      return json(
        { error: "conflict", fields: { email: "That email already has a portal account. Nothing was created." } },
        409
      );
    }
    throw error;
  }
  const row = await getOwnerById(db, id);
  if (!row) return json({ error: "server_error" }, 500);
  return json({ owner: createdOwnerJson(row) }, 201);
}

export async function createTeamCar(request: Request, db: PortalD1, agent: string): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const extra = unknownKeys(
    body.value,
    CAR_CREATE_KEYS,
    "Only ownerId, year, make, model, color, licensePlate, vin, insuranceStatus and insuranceType can be set here."
  );
  if (extra) return extra;
  const parsed = parseCarCreate(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const owner = await getOwnerById(db, parsed.value.ownerId);
  if (!owner) return validationError({ ownerId: "Owner not found." });
  // 0047 insurance (FE-181): optional, defaults to null. Refuse before inserting if 0047 is not applied yet.
  const insurance: InsurancePatch = {};
  if ("insuranceStatus" in parsed.value) insurance.insuranceStatus = parsed.value.insuranceStatus ?? null;
  if ("insuranceType" in parsed.value) insurance.insuranceType = parsed.value.insuranceType ?? null;
  if (setsInsuranceValue(insurance) && !(await insuranceColumnsReady(db))) {
    return json({ error: "conflict", reason: "migration_pending" }, 409);
  }
  let id: number;
  try {
    id = await insertCar(db, parsed.value);
  } catch (error) {
    if (uniqueField(error) === "vin") {
      return json({ error: "conflict", fields: { vin: "A car with this VIN already exists." } }, 409);
    }
    throw error;
  }
  await setCarInsurance(db, id, insurance);
  const row = await getCarById(db, id);
  if (!row) return json({ error: "server_error" }, 500);
  const car = await withOneCarInsurance(db, carJson(row));
  delete car.ownerEmail;
  delete car.ownerName;
  let writeLogId: number | null = null;
  try {
    const [, logId] = await runLogged(
      db,
      db.prepare(`UPDATE cars SET updated_at = updated_at WHERE id = ?`).bind(id),
      writeLogStatement(db, {
        agentName: agent,
        action: "car.update",
        carId: id,
        entityId: id,
        before: null,
        after: { created: true, ...car },
      })
    );
    writeLogId = logId;
  } catch {
    writeLogId = null;
  }
  return json({ car, writeLogId }, 201);
}
