import { handleMarketplace, type MarketplaceEnv } from "../../../lib/public/marketplace-endpoint";

/**
 * Cloudflare Pages Function for /api/public/marketplace. 404 until the MARKETPLACE_PUBLIC variable is "1".
 * Not part of the static export.
 */
export function onRequest(context: { request: Request; env: MarketplaceEnv }): Promise<Response> {
  return handleMarketplace(context.request, context.env);
}
