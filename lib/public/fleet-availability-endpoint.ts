/**
 * GET /api/public/fleet-availability: merged unavailable date ranges per tracked Panamerica fleet car (no partner
 * cars) for the next 90 days.
 * Unauthenticated, GET and HEAD only, no query parameters read. Body: { cars: [{ slug, unavailable: [{ start, end }] }] }.
 * Nothing else is returned. Cached publicly for 10 minutes. On a DB error: 503 { error: "unavailable" }, no-store.
 * Reads fleet_availability_bookings (migration 0039) when present; works the same without it.
 */
import type { PortalD1 } from "../../lib/portal/d1";
import { todayEastern } from "../../lib/portal/ledger";
import { loadFleetAvailability } from "./fleet-availability";

export type FleetAvailabilityEnv = { DB?: PortalD1 };

export const FLEET_AVAILABILITY_CACHE = "public, max-age=600, s-maxage=600";

const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
};

function reply(body: unknown, status: number, cache: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "cache-control": cache, ...extra },
  });
}

export async function handleFleetAvailability(
  request: Request,
  env: FleetAvailabilityEnv,
  now: Date = new Date(),
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return reply({ error: "method_not_allowed" }, 405, "no-store", { allow: "GET, HEAD" });
  }
  if (!env.DB) return reply({ error: "unavailable" }, 503, "no-store");
  try {
    const body = await loadFleetAvailability(env.DB, todayEastern(now));
    const response = reply(body, 200, FLEET_AVAILABILITY_CACHE);
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers: response.headers });
    }
    return response;
  } catch {
    return reply({ error: "unavailable" }, 503, "no-store");
  }
}
