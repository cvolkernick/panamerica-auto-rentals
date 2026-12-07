import {
  handlePartners,
  type PartnersEnv,
} from "../../../lib/public/partners-endpoint";

/**
 * Cloudflare Pages Function for /api/public/partners: the public names shown on the Partners page. Not gated by
 * MARKETPLACE_PUBLIC (Partners is already public). Not part of the static export.
 */
export function onRequest(context: {
  request: Request;
  env: PartnersEnv;
}): Promise<Response> {
  return handlePartners(context.request, context.env);
}
