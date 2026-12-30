import type { PortalD1 } from "../d1";
import { getCarById } from "../db";
import type { PortalEnv } from "../env";
import { json } from "../http";
import { ownerCarWindow } from "../owner-car-windows";
import { getEnabledCarIntegration, getVehicleTelemetry, NOT_AVAILABLE_MESSAGE } from "./index";

const ADMIN_TELEMETRY_RE = /^\/api\/portal\/admin\/cars\/([1-9]\d*)\/telemetry$/;
const OWNER_TELEMETRY_RE = /^\/api\/portal\/cars\/([1-9]\d*)\/telemetry$/;

function parseCarId(raw: string): number | null {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function noStoreJson(body: unknown, status = 200): Response {
  const res = json(body, status);
  res.headers.set("cache-control", "no-store");
  return res;
}

function methodNotAllowed(allow: string): Response {
  const res = json({ error: "method_not_allowed" }, 405);
  res.headers.set("allow", allow);
  return res;
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

export type OwnerTelemetryAccess = "current" | "past" | "none";

/**
 * Explicit current-owner check for live vehicle telemetry.
 * Unlike getOwnerVisibleCar(), past owners and owners of retired cars are refused (403).
 */
export async function checkCurrentOwnerAccess(
  db: PortalD1,
  carId: number,
  ownerId: number
): Promise<OwnerTelemetryAccess> {
  const window = await ownerCarWindow(db, ownerId, carId);
  if (!window) return "none";

  const car = await db
    .prepare("SELECT id, owner_id, status FROM cars WHERE id = ?")
    .bind(carId)
    .first<{ id: number; owner_id: number | null; status: string | null }>();
  if (!car) return "none";

  const isCurrent =
    !window.readOnly &&
    window.end === null &&
    Number(car.owner_id) === ownerId &&
    car.status !== "retired";

  return isCurrent ? "current" : "past";
}

export async function routeAdminTelemetry(
  db: PortalD1,
  env: PortalEnv,
  path: string,
  method: string,
  options?: { now?: Date; fetchImpl?: typeof fetch }
): Promise<Response | null> {
  const match = ADMIN_TELEMETRY_RE.exec(path);
  if (!match) return null;
  if (method !== "GET") return methodNotAllowed("GET");

  const carId = parseCarId(match[1]);
  if (carId === null) return notFound();

  const car = await getCarById(db, carId);
  if (!car) return notFound();

  const payload = await getVehicleTelemetry(db, env, carId, {
    role: "admin",
    now: options?.now,
    fetchImpl: options?.fetchImpl,
  });
  return noStoreJson(payload);
}

export async function routeOwnerTelemetry(
  db: PortalD1,
  env: PortalEnv,
  path: string,
  method: string,
  ownerId: number,
  options?: { now?: Date; fetchImpl?: typeof fetch }
): Promise<Response | null> {
  const match = OWNER_TELEMETRY_RE.exec(path);
  if (!match) return null;
  if (method !== "GET") return methodNotAllowed("GET");

  const carId = parseCarId(match[1]);
  if (carId === null) return notFound();

  const access = await checkCurrentOwnerAccess(db, carId, ownerId);
  if (access === "none") return notFound();
  if (access === "past") {
    return noStoreJson({ error: "forbidden", reason: "past_owner" }, 403);
  }

  const payload = await getVehicleTelemetry(db, env, carId, {
    role: "owner",
    now: options?.now,
    fetchImpl: options?.fetchImpl,
  });

  // Recheck location access after the provider call in case ownership or the flag changed meanwhile.
  if (payload.status === "ok" && "location" in payload) {
    const current = await checkCurrentOwnerAccess(db, carId, ownerId);
    if (current === "none") return notFound();
    if (current === "past") return noStoreJson({ error: "forbidden", reason: "past_owner" }, 403);
    const integration = await getEnabledCarIntegration(db, carId);
    if (!integration) {
      return noStoreJson({ status: "not_available", message: NOT_AVAILABLE_MESSAGE });
    }
    if (Number(integration.owner_location) !== 1 || integration.provider !== payload.provider) {
      const copy = { ...payload };
      delete copy.location;
      return noStoreJson(copy);
    }
  }
  return noStoreJson(payload);
}
