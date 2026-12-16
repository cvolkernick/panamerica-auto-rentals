import {
  handleFleetAvailability,
  type FleetAvailabilityEnv,
} from "../../../lib/public/fleet-availability-endpoint";

/** Cloudflare Pages Function for GET /api/public/fleet-availability (read-only). Not part of the static export. */
export function onRequest(context: { request: Request; env: FleetAvailabilityEnv }): Promise<Response> {
  return handleFleetAvailability(context.request, context.env);
}
