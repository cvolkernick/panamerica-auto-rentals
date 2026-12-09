/**
 * GET /api/public/partners: the public names behind the Partners page. Unauthenticated, GET and HEAD only, no query
 * parameters read. Not gated by MARKETPLACE_PUBLIC (the Partners page is already public), but it exposes only the owners
 * who are on /partners/ today, plus, while MARKETPLACE_PUBLIC is "1", owners with a live Marketplace listing so the
 * card's "Listed by" link has an anchor to land on. Body: { owners: [{ slug, name, partner, cars }] }, where cars lists
 * the fleet slugs of the owner's active cars that are on the public /fleet/ page. Noindex, cached for a minute at the
 * edge so a rename shows up quickly.
 */
import type { PortalD1 } from "../portal/d1";
import { loadOwnerPublicFleetCars } from "../portal/partner-owner-cars";
import {
  loadPartnerOwnerRows,
  PARTNER_ACCOUNTS,
} from "../portal/partner-owner-rows";
import {
  buildPartnerOwners,
  type PartnerOwnerKey,
  type CarsLookup,
  type PartnerOwnersResponse,
} from "./partner-owners";

export type PartnersEnv = { DB?: PortalD1; MARKETPLACE_PUBLIC?: string };

const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
};

function reply(
  body: unknown,
  status: number,
  cache: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "cache-control": cache, ...extra },
  });
}

export async function handlePartners(
  request: Request,
  env: PartnersEnv,
  accounts: Readonly<Record<PartnerOwnerKey, number>> = PARTNER_ACCOUNTS,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return reply({ error: "method_not_allowed" }, 405, "no-store", {
      allow: "GET, HEAD",
    });
  }
  if (!env.DB)
    return reply(
      { owners: [], carsLookup: "failed" } satisfies PartnersResponseShape,
      200,
      "public, s-maxage=60",
    );
  try {
    const rows = await loadPartnerOwnerRows(env.DB, {
      includeListings: env.MARKETPLACE_PUBLIC === "1",
      accounts,
    });
    const owners = buildPartnerOwners(rows);
    // Attach each owner's active cars that are on the public fleet, as fleet slugs. If this lookup fails, say so with
    // carsLookup: "failed": the Partners page then shows every current owner without a car list, rather than hiding
    // owners it cannot check (Chris 2026-12-09 7:16 AM ET: hide owner cards with no active public cars).
    let carsLookup: CarsLookup = "ok";
    try {
      const carsByAccount = await loadOwnerPublicFleetCars(env.DB);
      for (const owner of owners) {
        const row = rows.find((candidate) => candidate.public_slug === owner.slug);
        if (row?.account === undefined) continue;
        owner.cars = carsByAccount.get(row.account) ?? [];
      }
    } catch {
      carsLookup = "failed";
      for (const owner of owners) owner.cars = [];
    }
    return reply(
      { owners, carsLookup } satisfies PartnersResponseShape,
      200,
      "public, s-maxage=60",
    );
  } catch {
    return reply({ error: "server_error" }, 500, "no-store");
  }
}

type PartnersResponseShape = PartnerOwnersResponse;
