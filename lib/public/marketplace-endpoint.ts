/**
 * GET /api/public/marketplace: the public Marketplace feed. Unauthenticated, GET and HEAD only, no query parameters
 * read, no identifiers in or out. Answers 404 unless the MARKETPLACE_PUBLIC flag is exactly "1", so shipping this
 * code exposes nothing until Chris flips the flag. The body is { listings: [...] } built by buildMarketplaceListings.
 * Responses are noindex and cached at the edge for ten minutes.
 */
import type { PortalD1 } from "../portal/d1";
import { loadMarketplaceRows } from "../portal/marketplace-rows";
import { buildMarketplaceListings, type MarketplaceResponse } from "./marketplace";

export type MarketplaceEnv = { DB?: PortalD1; MARKETPLACE_PUBLIC?: string };

const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
};

function reply(body: unknown, status: number, cache: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, "cache-control": cache, ...extra } });
}

export async function handleMarketplace(request: Request, env: MarketplaceEnv): Promise<Response> {
  if (env.MARKETPLACE_PUBLIC !== "1") return reply({ error: "not_found" }, 404, "no-store");
  if (request.method !== "GET" && request.method !== "HEAD") {
    return reply({ error: "method_not_allowed" }, 405, "no-store", { allow: "GET, HEAD" });
  }
  if (!env.DB) return reply({ listings: [] } satisfies MarketplaceResponse, 200, "public, s-maxage=60");
  try {
    const listings = buildMarketplaceListings(await loadMarketplaceRows(env.DB));
    return reply({ listings } satisfies MarketplaceResponse, 200, "public, s-maxage=600");
  } catch {
    return reply({ error: "server_error" }, 500, "no-store");
  }
}
