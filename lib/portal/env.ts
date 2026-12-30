import type { PortalD1 } from "./d1";
import type { DriveEnv } from "./drive";
import type { ReceiptBucket } from "./receipts";

/** Pages project env. PORTAL_DEV_AUTH and PORTAL_SETUP_TOKEN stay unset in production docs. */
/**
 * GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN (encrypted secrets)
 * and optional GOOGLE_DRIVE_RECEIPTS_FOLDER_ID come from DriveEnv (lib/portal/drive.ts). They let
 * the portal stream archived receipts from Drive (FE-48) and enable RECEIPTS_BACKEND=drive|dual.
 */
export type PortalEnv = DriveEnv & {
  DB?: PortalD1;
  ADMIN_EMAILS?: string;
  PORTAL_DEV_AUTH?: string;
  PORTAL_DEV_EMAIL?: string;
  /** Operator secret. Unset means the setup route does nothing. */
  PORTAL_SETUP_TOKEN?: string;
  /** HMAC pepper. Unset means login and setup cannot seal a password. */
  PORTAL_PEPPER?: string;
  /** Team connector service token (Bearer). Unset or shorter than 32 chars disables /api/portal/team. */
  PORTAL_TEAM_TOKEN?: string;
  /**
   * Optional read-only team token (Bearer). Authorizes GET routes under /api/portal/team only;
   * any other method gets 403 read_only_token. Unset, empty or shorter than 32 chars never matches.
   * The team API stays disabled unless PORTAL_TEAM_TOKEN is set.
   */
  PORTAL_TEAM_READ_TOKEN?: string;
  /**
   * Optional create-only expense token (Bearer), a separate secret from the other two. It can read
   * (GET), propose expense batches, and commit a batch an admin approved in the portal. It cannot
   * write an expense directly and cannot edit or delete anything. Unset, short, or equal to another
   * team token never matches. The team API stays disabled unless PORTAL_TEAM_TOKEN is set.
   */
  PORTAL_TEAM_EXPENSE_TOKEN?: string;
  /**
   * Payout token (Naka, optional, its own secret, 32+ chars, never equal to another team token): reads one
   * owner's fleet statement and records that owner's payout, for the owner ids in team-payout-scope.ts only.
   * Nothing else. Unset, short or equal to another team token means it never matches. The team API stays
   * disabled unless PORTAL_TEAM_TOKEN is set.
   */
  PORTAL_TEAM_PAYOUT_TOKEN?: string;
  /**
   * Ops payout token (Helm, optional, its own secret, 32+ chars, never equal to any other team token): the same
   * two owner routes as the payout token (GET /owners/:id/fleet-statement, POST /owners/:id/payouts) and
   * GET /whoami, nothing else, but for ANY owner that exists in D1 instead of only the ids in
   * team-payout-scope.ts. Same 422 amount cap, 409 duplicate-reference and period guards. Unset, short or equal
   * to another team token means it never matches (fail closed); it never affects the payout token. The team API
   * stays disabled unless PORTAL_TEAM_TOKEN is set.
   */
  PORTAL_TEAM_OPS_PAYOUT_TOKEN?: string;
  /**
   * W-9 encryption key (docs/w9.md): 32 random bytes, base64 or base64url, set as an encrypted
   * Pages secret. Separate from PORTAL_PEPPER. Unset or malformed means W-9s cannot be saved or
   * read; nothing falls back to plaintext.
   */
  W9_ENCRYPTION_KEY?: string;
  /**
   * Private R2 bucket for expense receipts and invoices (migration 0018, docs/receipts.md). Unset
   * means uploads and downloads answer 503 receipts_unavailable; expenses without a file still work.
   */
  RECEIPTS?: ReceiptBucket;
  /**
   * Which storage holds receipt bytes (FE-46): r2 (default when unset), drive, or dual. Anything
   * else answers 503 receipts_unavailable. See docs/receipts-storage-migration.md.
   */
  RECEIPTS_BACKEND?: string;
  /** With RECEIPTS_BACKEND=dual: which copy is read first, r2 (default) or drive. */
  RECEIPTS_READ_FROM?: string;
  /**
   * Outbound portal email notifications (lib/portal/notifications). When RESEND_API_KEY and
   * EMAIL_FROM are both set, notifications go out through the Resend HTTP API. Otherwise sending
   * is a logged no-op and portal requests behave exactly as before. EMAIL_REPLY_TO is optional.
   */
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL_REPLY_TO?: string;
  /**
   * DIMO vehicle telemetry credentials (FE-216, Pages encrypted secrets).
   * Never sent to the browser or logged. When unset, enabled DIMO integrations answer unavailable.
   */
  DIMO_CLIENT_ID?: string;
  DIMO_API_KEY?: string;
  DIMO_REDIRECT_URI?: string;
};
