import type { PortalEnv } from "../lib/portal/env";
import { portalApexRedirect } from "../lib/portal/hosts";
import { ownerSignedOutRedirect } from "../lib/portal/owner-signed-out-redirect";

type PagesContext = {
  request: Request;
  next: () => Promise<Response>;
  env?: PortalEnv;
};

/**
 * Sends only /owner, /manager, /admin, and /api/portal from the apex host to www.
 * Public pages keep whatever routing they already have.
 * Signed-out visitors to /owner/* (except /owner/invite/) go to /sign-in/?next=...
 */
export async function onRequest(context: PagesContext): Promise<Response> {
  const redirect = portalApexRedirect(context.request);
  if (redirect) return redirect;
  const signedOut = await ownerSignedOutRedirect(context.request, context.env);
  if (signedOut) return signedOut;
  return context.next();
}
