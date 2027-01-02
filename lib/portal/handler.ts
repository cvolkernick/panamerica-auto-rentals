import {
  getPasswordHash,
  carJson,
  countStoredAdmins,
  deleteCar,
  deleteLedgerEntry,
  getCarById,
  getCarByPlateKey,
  getLedgerEntry,
  getOwnedCar,
  getOwnerById,
  insertCar,
  insertLedgerEntry,
  insertOwner,
  isForeignKeyError,
  ledgerJson,
  listAllCars,
  listLedgerEntries,
  listOwners,
  ownerJson,
  uniqueField,
  updateCar,
  updateLedgerEntry,
  updateOwner,
  type CarRow,
  type LedgerRow,
  type OwnerRow,
} from "./db";
import {
  insuranceColumnsReady,
  setCarInsurance,
  setsInsuranceValue,
  withCarInsurance,
  withOneCarInsurance,
  type InsurancePatch,
} from "./car-insurance";
import { ADMIN_CAR_PHOTO_PATH, CAR_PHOTO_SERVE_PATH, routeAdminCarPhoto, serveCarPhoto, withCarPhoto, withCarPhotos } from "./car-photos";
import { connectorCapabilitiesJson } from "./connector-capabilities";
import type { PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { portalApexRedirect } from "./hosts";
import { forbidden, json, readJson, readOptionalJson, validationError } from "./http";
import { createOwnerInvite, handleInvite } from "./invite";
import { currentMonthEastern, ledgerTotals, monthBounds } from "./ledger";
import { ownerViewDb } from "./ledger-start";
import { resolveViewAs } from "./view-as-owner";
import { guardConflictCode } from "./car-history";
import { authenticate, handleLogin, handleLogout, handleSetupPassword, requireCsrf } from "./login";
import { routeAdminManagers } from "./manager-routes";
import { findManagerRole } from "./managers";
import { routeAdminMaintenance } from "./maintenance-routes";
import { routeAdminMaintenanceApprovals } from "./maintenance-approval-chain";
import {
  routeAdminMaintenanceSettings,
  routeOwnerMaintenanceApprovals,
} from "./owner-maintenance-approval";
import { isManagerPath, routeManager } from "./manager-view";
import { accountRoleMap, grantOwnerRole } from "./owner-role";
import { listOwnerCars, ownerCarById, setOwnerPurchasePrice } from "./purchase-price";
import { getOwnerVisibleCar } from "./owner-visible-cars";
import { routeOwnerListing } from "./sale-listing";
import { routeOwnerPublicName } from "./owner-public-name";
import { listAccountSmsAdmin, routeAccountSms } from "./account-sms";
import { routeOwnerCosts } from "./owner-costs-store";
import { routeCarArchiveAdmin } from "./car-archive";
import { routeCarTransfers } from "./car-transfers";
import { routeOwnerRepayments } from "./owner-repayments";
import { accountRoles } from "./roles";
import { routeAdminMoney, routeOwnerMoney } from "./money-routes";
import { routeAdminUtilization } from "./admin-utilization";
import { ADMIN_CAR_BLOCKS_PATH, routeAdminCarBlocks } from "./car-blocks";
import { routeAdminMaintenancePage, routeOwnerMaintenancePage } from "./car-maintenance-page";
import { routeAdminTelemetry, routeOwnerTelemetry } from "./integrations/routes";
import { routeAdminBusinessFinancials } from "./business-financials";
import { RENTER_CHARGES_ADMIN_PREFIX, routeRenterCharges } from "./renter-charges";
import { routeOwnerAnalytics } from "./owner-analytics-routes";
import { receiptDownload } from "./receipts";
import { readUsageRecord, storageStatusJson } from "./receipts-usage";
import { handleTeam, isTeamPath } from "./team";
import { routeAdminBatches } from "./team-expense-batches";
import { routeAdminExpenseRequests } from "./manager-expense-requests";
import { routeAdminW9, routeSelfW9, W9_SELF_PATH } from "./w9-routes";
import { routeSelfW9Gate, W9_GATE_PATH } from "./w9-gate";
import { carDeleteConflict } from "./money-store";
import {
  parseCarCreate,
  parseCarPatch,
  parseLedgerCreate,
  parsePurchasePrice,
  parseLedgerMonth,
  parseLedgerPatch,
  parseOwnerCreate,
  parseOwnerPatch,
  type CarWrite,
  type LedgerPatch,
  type LedgerWrite,
  type OwnerWrite,
} from "./validate";

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) return null;
  return id;
}

function requireDb(env: PortalEnv): PortalD1 | Response {
  if (!env.DB) return json({ error: "database_unconfigured" }, 500);
  return env.DB;
}

async function withUnique(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    const field = uniqueField(error);
    if (field === "vin") {
      return json(
        { error: "conflict", fields: { vin: "A car with this VIN already exists." } },
        409
      );
    }
    if (field === "email") {
      return json(
        {
          error: "conflict",
          fields: {
            email:
              "That email already has a portal account. It was not linked. To make it an owner, choose it under Existing account and confirm.",
          },
        },
        409
      );
    }
    throw error;
  }
}

function ownerWriteFromRow(row: OwnerRow, patch: Partial<OwnerWrite>): OwnerWrite {
  return {
    name: patch.name ?? row.name,
    email: patch.email ?? row.email.trim().toLowerCase(),
    storedAdmin:
      patch.storedAdmin !== undefined ? patch.storedAdmin : Number(row.is_admin) === 1,
    promoFirstMonth:
      patch.promoFirstMonth !== undefined ? patch.promoFirstMonth : (row.promo_first_month ?? null),
    promoStartDate:
      patch.promoStartDate !== undefined ? patch.promoStartDate : (row.promo_start_date ?? null),
  };
}

function ledgerWriteFromRow(row: LedgerRow, patch: LedgerPatch): LedgerWrite {
  return {
    entryDate: patch.entryDate ?? row.entry_date,
    type: patch.type ?? row.type,
    amountCents: patch.amountCents ?? Number(row.amount_cents),
    note: patch.note !== undefined ? patch.note : row.note,
  };
}

async function ledgerConstraint(error: unknown, db: PortalD1, carId: number): Promise<Response | null> {
  if (isForeignKeyError(error)) {
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    return json({ error: "conflict", reason: "foreign_key" }, 409);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/CHECK constraint failed/i.test(message)) {
    return validationError({ body: "That ledger entry is not valid." });
  }
  return null;
}

/** 0047 insurance fields present in a parsed car create/patch (absent keys are left out). */
function insuranceOf(value: InsurancePatch): InsurancePatch {
  const out: InsurancePatch = {};
  if ("insuranceStatus" in value) out.insuranceStatus = value.insuranceStatus ?? null;
  if ("insuranceType" in value) out.insuranceType = value.insuranceType ?? null;
  return out;
}

function insurancePending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

function carWriteFromRow(row: CarRow, patch: Partial<CarWrite>): CarWrite {
  return {
    ownerId: patch.ownerId ?? Number(row.owner_id),
    year: patch.year ?? Number(row.year),
    make: patch.make ?? row.make,
    model: patch.model ?? row.model,
    color: patch.color ?? row.color,
    licensePlate: patch.licensePlate ?? row.license_plate,
    vin: patch.vin ?? row.vin,
  };
}

async function ensureOwner(db: PortalD1, ownerId: number): Promise<Response | null> {
  const owner = await getOwnerById(db, ownerId);
  if (!owner) return validationError({ ownerId: "Owner not found." });
  return null;
}

export async function handlePortal(request: Request, env: PortalEnv): Promise<Response> {
  try {
    const redirect = portalApexRedirect(request);
    if (redirect) return redirect;
    return await route(request, env);
  } catch (error) {
    // Record-retention guards (migration 0022 triggers) are conflicts, not server errors.
    const guard = guardConflictCode(error);
    if (guard) return json({ error: "conflict", reason: guard }, 409);
    console.error(error instanceof Error ? error.name : "portal_error");
    return json({ error: "server_error" }, 500);
  }
}

async function route(request: Request, env: PortalEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  if (!path.startsWith("/api/portal")) return notFound();

  const dbOrResponse = requireDb(env);
  if (dbOrResponse instanceof Response) return dbOrResponse;
  const db = dbOrResponse;

  if (path === "/api/portal/login") return handleLogin(request, env, db);
  if (path === "/api/portal/setup-password") return handleSetupPassword(request, env, db);
  if (path === "/api/portal/invite") return handleInvite(request, env, db);
  // Team connector: service token only. Cookie sessions never reach it, and the token never reaches admin routes.
  if (isTeamPath(path)) return handleTeam(request, env, db, path);

  const auth = await authenticate(request, env, db);
  if (auth instanceof Response) return auth;

  if (path === "/api/portal/logout") return handleLogout(request, db, auth);

  if (method !== "GET" && method !== "HEAD") {
    const denied = await requireCsrf(request, auth);
    if (denied) return denied;
  }

  // Admin "View as owner" preview: ownerId is honored only for an admin session, only on reads.
  const viewAs = await resolveViewAs(request, env, db, auth, path, method);
  if (viewAs.kind === "error") return viewAs.response;
  const previewOwner = viewAs.kind === "preview" ? viewAs.owner : null;
  const viewOwner = previewOwner ?? auth.owner;

  if (path === "/api/portal/session") {
    if (method !== "GET") return methodNotAllowed("GET");
    const roles = await accountRoles(db, auth.owner);
    const viewAsJson = previewOwner ? { viewAs: { ownerId: previewOwner.id, name: previewOwner.name, readOnly: true } } : {};
    return json({ email: auth.email, owner: auth.owner, csrfToken: auth.csrfToken, ...roles, ...viewAsJson });
  }

  // Expense receipt files. Any signed-in account may ask; access is decided per file (receipts.ts).
  const fileMatch = path.match(/^\/api\/portal\/files\/([1-9]\d*)$/);
  if (fileMatch) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    const fileId = parsePathId(fileMatch[1]);
    if (fileId === null) return notFound();
    return receiptDownload(env, db, fileId, { id: auth.owner.id, isAdmin: auth.owner.isAdmin });
  }

  // Uploaded car photos (FE-155). Any signed-in account may view; a car with none answers 404 and the page
  // falls back to the static fleet-page photo.
  const carPhotoMatch = CAR_PHOTO_SERVE_PATH.exec(path);
  if (carPhotoMatch) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    const photoCarId = parsePathId(carPhotoMatch[1]);
    if (photoCarId === null) return notFound();
    return serveCarPhoto(request, env, db, photoCarId);
  }

  // Manager view: read-only, scoped to this account's managers row and its assignment windows.
  if (isManagerPath(path)) return routeManager(request, db, path, method, auth.owner.id, env);

  // W-9: every signed-in account (owner or manager) submits its own. The account is the session's.
  if (path === W9_SELF_PATH) return routeSelfW9(request, env, db, method, viewOwner.id);
  if (path === W9_GATE_PATH) {
    const manager = await findManagerRole(db, viewOwner.id);
    const submitPath = manager && !(await accountRoles(db, viewOwner)).roles.owner ? "/manager/#w9" : "/owner/account/#w9";
    return routeSelfW9Gate(db, method, viewOwner.id, submitPath);
  }

  // Phone and SMS consent: every signed-in account edits its own. GET may follow view-as; writes use the session.
  const accountSms = await routeAccountSms(request, db, path, method, viewOwner.id, auth.owner.id);
  if (accountSms) return accountSms;

  // Owner routes read through an owner-view binding: a car's money starts at the owner's window
  // start from ownerCarWindows() (owner-car-windows.ts), so a new owner never sees the previous
  // owner's months. Admin and manager routes keep the plain binding and the ledger start.
  const ownerDb = ownerViewDb(db, viewOwner.id);

  if (path === "/api/portal/cars") {
    if (method !== "GET") return methodNotAllowed("GET");
    return json({ cars: await withCarInsurance(db, await withCarPhotos(db, await listOwnerCars(ownerDb, viewOwner.id))) });
  }

  // The owner's own public display name (migration 0026): shown on Marketplace cards. Self-service, no admin step.
  const publicName = await routeOwnerPublicName(request, db, path, method, viewOwner.id);
  if (publicName) return publicName;

  // FE-81 My costs (migration 0029): the session owner's own private car costs. Owner-scoped by owner_id and the
  // owner's own car windows; no admin or manager route reads them.
  const ownerCosts = await routeOwnerCosts(request, db, ownerDb, path, method, viewOwner.id);
  if (ownerCosts) return ownerCosts;

  const ownerListing = await routeOwnerListing(request, db, path, method, viewOwner.id);
  if (ownerListing) return ownerListing;

  const ownerMoney = await routeOwnerMoney(request, ownerDb, path, method, viewOwner.id);
  if (ownerMoney) return ownerMoney;

  const ownerAnalytics = await routeOwnerAnalytics(request, ownerDb, path, method, viewOwner.id, {
    promoFirstMonth: viewOwner.promoFirstMonth,
    promoStartDate: viewOwner.promoStartDate ?? null,
  });
  if (ownerAnalytics) return ownerAnalytics;

  const ownerMaintenanceApprovals = await routeOwnerMaintenanceApprovals(request, db, path, method, viewOwner.id, env);
  if (ownerMaintenanceApprovals) return ownerMaintenanceApprovals;

  const ownerMaintenancePage = await routeOwnerMaintenancePage(request, ownerDb, path, method, viewOwner.id);
  if (ownerMaintenancePage) return ownerMaintenancePage;

  const ownerTelemetry = await routeOwnerTelemetry(db, env, path, method, viewOwner.id);
  if (ownerTelemetry) return ownerTelemetry;

  const ownedCar = path.match(/^\/api\/portal\/cars\/([1-9]\d*)$/);
  if (ownedCar) {
    if (method !== "GET" && method !== "PATCH") return methodNotAllowed("GET, PATCH");
    const id = parsePathId(ownedCar[1]);
    if (id === null) return notFound();
    if (method === "GET") {
      const car = await ownerCarById(ownerDb, id, viewOwner.id);
      if (!car) return notFound();
      return json({ car: await withOneCarInsurance(db, await withCarPhoto(db, car)) });
    }
    const owned = await getOwnedCar(db, id, viewOwner.id);
    if (!owned) {
      // A past owner keeps read-only access to their window (A1b); writes are refused, never 404-hidden.
      if (await getOwnerVisibleCar(db, id, viewOwner.id)) return json({ error: "conflict", reason: "read_only" }, 409);
      return notFound();
    }
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parsePurchasePrice(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    const saved = await setOwnerPurchasePrice(db, id, viewOwner.id, parsed.value);
    if (!saved.ok) {
      if (saved.reason === "migration_pending") {
        return json({ error: "conflict", reason: "migration_pending" }, 409);
      }
      if (saved.reason === "read_only") return json({ error: "conflict", reason: "read_only" }, 409);
      if (saved.reason === "invalid") {
        return validationError({
          purchasePriceCents: "Enter a purchase price greater than zero, in cents, or null to clear it.",
        });
      }
      return notFound();
    }
    return json({ car: await withOneCarInsurance(db, saved.car) });
  }

  if (path.startsWith("/api/portal/admin")) {
    if (!auth.owner.isAdmin) return forbidden("not_admin");
    return routeAdmin(request, db, env, path, method, auth.owner.id);
  }

  return notFound();
}

async function routeLedger(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  const entryMatch = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/ledger\/([1-9]\d*)$/);
  if (entryMatch) {
    const carId = parsePathId(entryMatch[1]);
    const entryId = parsePathId(entryMatch[2]);
    if (carId === null || entryId === null) return notFound();
    const car = await getCarById(db, carId);
    if (!car) return notFound();
    if (method === "PATCH") {
      const existing = await getLedgerEntry(db, carId, entryId);
      if (!existing) return notFound();
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseLedgerPatch(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const next = ledgerWriteFromRow(existing, parsed.value);
      try {
        await updateLedgerEntry(db, carId, entryId, next);
      } catch (error) {
        const denied = await ledgerConstraint(error, db, carId);
        if (denied) return denied;
        throw error;
      }
      const row = await getLedgerEntry(db, carId, entryId);
      if (!row) return notFound();
      return json({ entry: ledgerJson(row) });
    }
    if (method === "DELETE") {
      const existing = await getLedgerEntry(db, carId, entryId);
      if (!existing) return notFound();
      await deleteLedgerEntry(db, carId, entryId);
      return json({ ok: true });
    }
    return methodNotAllowed("PATCH, DELETE");
  }

  const listMatch = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/ledger$/);
  if (!listMatch) return null;
  const carId = parsePathId(listMatch[1]);
  if (carId === null) return notFound();
  const car = await getCarById(db, carId);
  if (!car) return notFound();

  if (method === "GET") {
    const monthRaw = new URL(request.url).searchParams.get("month");
    const month = parseLedgerMonth(monthRaw);
    if (!month.ok) return validationError(month.fields);
    const rows = await listLedgerEntries(
      db,
      carId,
      month.value ? monthBounds(month.value) : undefined
    );
    const entries = rows.map(ledgerJson);
    return json({ entries, month: month.value, totals: ledgerTotals(entries) });
  }

  if (method === "POST") {
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseLedgerCreate(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    let id: number;
    try {
      id = await insertLedgerEntry(db, carId, parsed.value, actorId);
    } catch (error) {
      const denied = await ledgerConstraint(error, db, carId);
      if (denied) return denied;
      throw error;
    }
    const row = await getLedgerEntry(db, carId, id);
    if (!row) return json({ error: "server_error" }, 500);
    return json({ entry: ledgerJson(row) }, 201);
  }

  return methodNotAllowed("GET, POST");
}

async function routeAdmin(
  request: Request,
  db: PortalD1,
  env: PortalEnv,
  path: string,
  method: string,
  actorId: number
): Promise<Response> {
  const maintenanceSettings = await routeAdminMaintenanceSettings(request, db, path, method, actorId);
  if (maintenanceSettings) return maintenanceSettings;

  const adminCarPhoto = ADMIN_CAR_PHOTO_PATH.exec(path);
  if (adminCarPhoto) {
    const photoCarId = parsePathId(adminCarPhoto[1]);
    if (photoCarId === null) return notFound();
    return routeAdminCarPhoto(request, env, db, photoCarId, method, actorId);
  }

  const maintenanceApprovals = await routeAdminMaintenanceApprovals(request, db, path, method, actorId, env);
  if (maintenanceApprovals) return maintenanceApprovals;

  const maintenance = await routeAdminMaintenance(request, db, path, method, actorId, env);
  if (maintenance) return maintenance;

  const maintenancePage = await routeAdminMaintenancePage(request, db, path, method, actorId);
  if (maintenancePage) return maintenancePage;

  const adminTelemetry = await routeAdminTelemetry(db, env, path, method);
  if (adminTelemetry) return adminTelemetry;

  if (path === "/api/portal/admin/connector-capabilities") {
    if (method !== "GET") return methodNotAllowed("GET");
    return json(connectorCapabilitiesJson());
  }

  // Receipt storage level for the admin-only banner (FE-46). Written daily by the usage Worker.
  // null when the bucket is not bound or the check has not run yet; the page then shows nothing.
  if (path === "/api/portal/admin/receipts-storage") {
    if (method !== "GET") return methodNotAllowed("GET");
    const bound = env.RECEIPTS;
    const record = bound && typeof bound.get === "function" ? await readUsageRecord(bound) : null;
    return json({ storage: storageStatusJson(record) });
  }

  // Renter charges ledger (migration 0031): admin session only here; owners and managers stop at not_admin above.
  if (path === RENTER_CHARGES_ADMIN_PREFIX || path.startsWith(RENTER_CHARGES_ADMIN_PREFIX + "/")) {
    const charges = await routeRenterCharges(request, db, path.slice(RENTER_CHARGES_ADMIN_PREFIX.length), method, "admin:" + actorId, {
      includePlate: true,
    });
    return charges ?? notFound();
  }

  const adminCarBlocks = ADMIN_CAR_BLOCKS_PATH.exec(path);
  if (adminCarBlocks) {
    const blockCarId = parsePathId(adminCarBlocks[1]);
    const blockId = adminCarBlocks[2] === undefined ? null : parsePathId(adminCarBlocks[2]);
    if (blockCarId === null || (adminCarBlocks[2] !== undefined && blockId === null)) return notFound();
    return routeAdminCarBlocks(request, db, blockCarId, blockId, method, actorId);
  }

  const utilization = await routeAdminUtilization(request, db, path, method);
  if (utilization) return utilization;

  // Business financials (migration 0033): the business's own expenses and revenue plus the fleet management-fee
  // rollup. Admin session only here; owners and managers stop at not_admin above, team tokens never reach admin.
  const business = await routeAdminBusinessFinancials(request, db, path, method, actorId, { env });
  if (business) return business;

  const managers = await routeAdminManagers(request, db, path, method, actorId);
  if (managers) return managers;

  // Car history A2: reconcile / transfer-owner / transfer-manager / retire, and owner repayments.
  const transfers = await routeCarTransfers(request, db, path, method, actorId);
  if (transfers) return transfers;

  const repayments = await routeOwnerRepayments(request, db, path, method, actorId);
  if (repayments) return repayments;

  // Car history B: segments, closing snapshots (sha256 + drift) and the full car archive.
  const archive = await routeCarArchiveAdmin(request, db, path, method);
  if (archive) return archive;

  const w9 = await routeAdminW9(env, db, path, method);
  if (w9) return w9;

  const batches = await routeAdminBatches(request, db, path, method, actorId);
  if (batches) return batches;

  const managerExpenses = await routeAdminExpenseRequests(request, db, path, method, actorId, env);
  if (managerExpenses) return managerExpenses;

  const money = await routeAdminMoney(request, db, path, method, actorId, env);
  if (money) return money;

  const ledger = await routeLedger(request, db, path, method, actorId);
  if (ledger) return ledger;

  if (path === "/api/portal/admin/owners") {
    if (method === "GET") {
      const [owners, roles, sms] = await Promise.all([listOwners(db), accountRoleMap(db), listAccountSmsAdmin(db)]);
      return json({
        owners: owners.map((row) => ({
          ...ownerJson(row, env),
          roles: roles.get(Number(row.id)) ?? { owner: true, manager: false },
          ...(sms.get(Number(row.id)) ?? {
            phone: null,
            smsOptIn: false,
            smsOptInAt: null,
            smsOptOutAt: null,
            smsConsentVersion: null,
            smsConsentSource: null,
          }),
        })),
      });
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseOwnerCreate(body.value, null);
      if (!parsed.ok) return validationError(parsed.fields);
      return withUnique(async () => {
        const id = await insertOwner(db, parsed.value);
        const row = await getOwnerById(db, id);
        if (!row) return json({ error: "server_error" }, 500);
        return json({ owner: ownerJson(row, env) }, 201);
      });
    }
    return methodNotAllowed("GET, POST");
  }

  const inviteMatch = path.match(/^\/api\/portal\/admin\/owners\/([1-9]\d*)\/invite$/);
  if (inviteMatch) {
    const id = parsePathId(inviteMatch[1]);
    if (id === null) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    // A dual-role account (also a manager) that already has a password: a new link would replace
    // that password, so it needs an explicit { reset: true }, the same rule as the managers route.
    if ((await getPasswordHash(db, id)) && (await findManagerRole(db, id))) {
      const options = await readOptionalJson(request);
      if (options?.reset !== true) return json({ error: "conflict", reason: "account_has_password" }, 409);
    }
    return createOwnerInvite(db, id);
  }

  // Add the owner role to an existing account (for example a manager who buys a car). The admin
  // picks the exact account id and confirms it; an email match never grants anything.
  const roleMatch = path.match(/^\/api\/portal\/admin\/owners\/([1-9]\d*)\/owner-role$/);
  if (roleMatch) {
    const id = parsePathId(roleMatch[1]);
    if (id === null) return notFound();
    if (method !== "POST") return methodNotAllowed("POST");
    const row = await getOwnerById(db, id);
    if (!row) return notFound();
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const record = body.value as Record<string, unknown> | null;
    if (record && typeof record === "object" && "email" in record) {
      // The account comes only from the admin's explicit pick, never from an email.
      return validationError({ email: "Add the owner role by the confirmed account id, not by email." });
    }
    if (!record || typeof record !== "object" || record.confirm !== true) {
      return validationError({ confirm: "Confirm this exact account before adding the owner role." });
    }
    const before = (await accountRoleMap(db)).get(id);
    if (!before?.owner) {
      const granted = await grantOwnerRole(db, id);
      if (granted === "migration_pending") return json({ error: "conflict", reason: "migration_pending" }, 409);
      if (granted === "not_found") return notFound();
    }
    const roles = (await accountRoleMap(db)).get(id) ?? { owner: true, manager: false };
    return json({ owner: { ...ownerJson(row, env), roles } });
  }

  const ownerMatch = path.match(/^\/api\/portal\/admin\/owners\/([1-9]\d*)$/);
  if (ownerMatch) {
    const id = parsePathId(ownerMatch[1]);
    if (id === null) return notFound();
    if (method === "GET") {
      const row = await getOwnerById(db, id);
      if (!row) return notFound();
      return json({ owner: ownerJson(row, env) });
    }
    if (method === "PATCH") {
      const existing = await getOwnerById(db, id);
      if (!existing) return notFound();
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseOwnerPatch(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const next = ownerWriteFromRow(existing, parsed.value);
      if (Number(existing.is_admin) === 1 && !next.storedAdmin) {
        const admins = await countStoredAdmins(db);
        if (admins <= 1) {
          return validationError({
            storedAdmin: "At least one admin is required.",
          });
        }
      }
      return withUnique(async () => {
        await updateOwner(db, id, next);
        const row = await getOwnerById(db, id);
        if (!row) return notFound();
        return json({ owner: ownerJson(row, env) });
      });
    }
    return methodNotAllowed("GET, PATCH");
  }

  if (path === "/api/portal/admin/cars") {
    if (method === "GET") {
      const cars = await listAllCars(db);
      return json({ cars: await withCarInsurance(db, await withCarPhotos(db, cars.map(carJson))) });
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseCarCreate(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const missing = await ensureOwner(db, parsed.value.ownerId);
      if (missing) return missing;
      const insurance = insuranceOf(parsed.value);
      if (setsInsuranceValue(insurance) && !(await insuranceColumnsReady(db))) return insurancePending();
      return withUnique(async () => {
        const id = await insertCar(db, parsed.value);
        await setCarInsurance(db, id, insurance);
        const row = await getCarById(db, id);
        if (!row) return json({ error: "server_error" }, 500);
        return json({ car: await withOneCarInsurance(db, carJson(row)) }, 201);
      });
    }
    return methodNotAllowed("GET, POST");
  }

  const byPlate = path.match(/^\/api\/portal\/admin\/cars\/by-plate\/([^/]+)$/);
  if (byPlate) {
    if (method !== "GET") return methodNotAllowed("GET");
    const row = await getCarByPlateKey(db, byPlate[1]);
    if (!row) return json({ error: "car_not_found" }, 404);
    return json({ car: await withOneCarInsurance(db, await withCarPhoto(db, carJson(row))) });
  }

  const carMatch = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)$/);
  if (carMatch) {
    const id = parsePathId(carMatch[1]);
    if (id === null) return notFound();
    if (method === "GET") {
      const row = await getCarById(db, id);
      if (!row) return notFound();
      return json({ car: await withOneCarInsurance(db, await withCarPhoto(db, carJson(row))) });
    }
    if (method === "PATCH") {
      const existing = await getCarById(db, id);
      if (!existing) return notFound();
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseCarPatch(body.value);
      if (!parsed.ok) return validationError(parsed.fields);
      const next = carWriteFromRow(existing, parsed.value);
      // Owner changes go only through POST /transfer-owner (reconcile first, $0 balances, month start).
      // Sending the current ownerId (or omitting it) is fine so existing edit forms keep working.
      if (Number(existing.owner_id) !== next.ownerId) {
        return json({ error: "owner_change_requires_transfer" }, 409);
      }
      const missing = await ensureOwner(db, next.ownerId);
      if (missing) return missing;
      if (setsInsuranceValue(insuranceOf(parsed.value)) && !(await insuranceColumnsReady(db))) return insurancePending();
      return withUnique(async () => {
        await updateCar(db, id, next);
        if ((await setCarInsurance(db, id, insuranceOf(parsed.value))) === "migration_pending") return insurancePending();
        const row = await getCarById(db, id);
        if (!row) return notFound();
        return json({ car: await withOneCarInsurance(db, await withCarPhoto(db, carJson(row))) });
      });
    }
    if (method === "DELETE") {
      const existing = await getCarById(db, id);
      if (!existing) return notFound();
      const conflict = await carDeleteConflict(db, id);
      if (conflict) return json({ error: "conflict", reason: conflict }, 409);
      try {
        await deleteCar(db, id);
      } catch (error) {
        // FK RESTRICT, or the 0022 history guard refusing to drop the history of a car with records.
        if (isForeignKeyError(error) || guardConflictCode(error) === "history_is_permanent") {
          return json({ error: "conflict", reason: "car_has_ledger" }, 409);
        }
        throw error;
      }
      return json({ ok: true });
    }
    return methodNotAllowed("GET, PATCH, DELETE");
  }

  return notFound();
}
