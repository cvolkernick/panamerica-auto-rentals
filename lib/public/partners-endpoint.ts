/**
 * GET /api/public/partners: the owners listed on the Partners page. Unauthenticated, GET and HEAD only, no query
 * parameters read, nothing written. Returns every current owner account (see lib/portal/partner-owner-rows.ts) that has
 * set a public display name; owners without one are left out and nothing stands in for a missing name. Body:
 * { owners: [{ slug, name, partner }] }, sorted by name. Noindex, cached in the browser and at the edge for a minute so a
 * rename shows up quickly.
 */
import type { PortalD1 } from "../portal/d1";
import {
  loadPartnerOwnerRows,
  PARTNER_ACCOUNTS,
} from "../portal/partner-owner-rows";
import {
  buildPartnerOwners,
  type PartnerOwnerKey,
  type PartnerOwnersResponse,
} from "./partner-owners";

export type PartnersEnv = { DB?: PortalD1 };

const CACHE = "public, max-age=60, s-maxage=60";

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
      { owners: [] } satisfies PartnersResponseShape,
      200,
      CACHE,
    );
  try {
    const rows = await loadPartnerOwnerRows(env.DB, { accounts });
    return reply(
      { owners: buildPartnerOwners(rows) } satisfies PartnersResponseShape,
      200,
      CACHE,
    );
  } catch {
    return reply({ error: "server_error" }, 500, "no-store");
  }
}

type PartnersResponseShape = PartnerOwnersResponse;
