/**
 * An owner's public display name: the one string that shows on their Marketplace cards (and, in the follow-up Partners
 * PR, on the Partners page). Chris 2026-12-07 3:27 AM ET: each owner sets it on their Account page; no admin approval and
 * no admin mapping. Pure functions only, no server imports: the Account page, the Marketplace card, the portal handler
 * and the Pages Functions bundle all share this one validator, so the browser can never accept what the server rejects.
 *
 * Effective name = the owner's saved display name, else a safe default derived from the owner record: first name plus
 * last initial ("Mike V."). The full legal name is never the default.
 */

export const DISPLAY_NAME_MIN = 2;
export const DISPLAY_NAME_MAX = 40;

export const DISPLAY_NAME_LENGTH_ERROR = `Use ${DISPLAY_NAME_MIN} to ${DISPLAY_NAME_MAX} characters.`;
export const DISPLAY_NAME_CONTACT_ERROR = "Leave out email addresses, phone numbers and web addresses.";
export const DISPLAY_NAME_CHARS_ERROR = "Use letters, numbers and ordinary punctuation.";

/** The public link target for a card's "Listed by" name. */
export const PARTNERS_PATH = "/partners/";

export type ListedBy = { name: string; href: string };

/** The stable anchor is random, not the name and not the owner id: a rename never breaks a link and no id is exposed. */
export const PUBLIC_SLUG_PATTERN = /^o[0-9a-f]{10}$/;

export function isPublicSlug(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_SLUG_PATTERN.test(value);
}

export function partnersHref(slug: string): string {
  return `${PARTNERS_PATH}#${slug}`;
}

const CONTROL_OR_MARKUP = /[\u0000-\u001f\u007f-\u009f\u2028\u2029<>]/;
const EMAIL_LIKE = /@/;
const URL_LIKE = /(?:https?:|ftp:|www\.|:\/\/|\/\/)/i;
const DOMAIN_LIKE = /(?:^|[^a-z0-9])[a-z0-9][a-z0-9-]*\.[a-z]{2,}(?![a-z0-9])/i;
const SPOKEN_DOMAIN = /\bdot\s*(?:com|net|org|io|co|us|app|ai|me)\b/i;
const PHONE_RUN = /\+?\d[\d\s().\-]{5,}\d/;

export type DisplayNameResult = { ok: true; value: string } | { ok: false; error: string };

/** Trim, collapse inner whitespace, then check length, contact details, web addresses, and odd characters. */
export function validateDisplayName(raw: unknown): DisplayNameResult {
  if (typeof raw !== "string") return { ok: false, error: DISPLAY_NAME_LENGTH_ERROR };
  const value = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
  const length = [...value].length;
  if (length < DISPLAY_NAME_MIN || length > DISPLAY_NAME_MAX) return { ok: false, error: DISPLAY_NAME_LENGTH_ERROR };
  if (CONTROL_OR_MARKUP.test(value)) return { ok: false, error: DISPLAY_NAME_CHARS_ERROR };
  const digits = value.replace(/\D/g, "").length;
  if (
    EMAIL_LIKE.test(value) ||
    URL_LIKE.test(value) ||
    DOMAIN_LIKE.test(value) ||
    SPOKEN_DOMAIN.test(value) ||
    PHONE_RUN.test(value) ||
    digits >= 7
  ) {
    return { ok: false, error: DISPLAY_NAME_CONTACT_ERROR };
  }
  return { ok: true, value };
}

/** "Mike Volkernick" becomes "Mike V."; a one-word name stays as it is. Null when that is not a valid public name. */
export function defaultDisplayName(ownerName: unknown): string | null {
  if (typeof ownerName !== "string") return null;
  const tokens = ownerName.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let candidate = tokens[0];
  if (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    const initial = [...last].find((char) => /\p{L}/u.test(char));
    if (initial) candidate = `${tokens[0]} ${initial.toLocaleUpperCase("en-US")}.`;
  }
  const result = validateDisplayName(candidate);
  return result.ok ? result.value : null;
}

export type EffectiveName = { name: string | null; set: string | null; defaultName: string | null };

/** What an owner shows publicly: the saved name if it is valid, else the first-name-and-initial default. */
export function effectiveDisplayName(ownerName: unknown, savedName: unknown): EffectiveName {
  const defaultName = defaultDisplayName(ownerName);
  const saved = typeof savedName === "string" && savedName.trim() !== "" ? validateDisplayName(savedName) : null;
  const set = saved && saved.ok ? saved.value : null;
  return { name: set ?? defaultName, set, defaultName };
}

export type PublicOwnerNameSource = "display" | "account";

/**
 * The one public owner name (Chris 2026-12-09 3:59 AM ET): the saved public display name when it is set and passes the
 * public-name checks, else the name the account was created with (owners.name) when that passes the same checks. Never an
 * email or phone number, and nothing derived from an email. Null when neither is usable: the owner is not shown.
 * Used by the Partners page and the Marketplace "Listed by" text so they always match.
 */
export function publicOwnerName(
  accountName: unknown,
  savedDisplayName: unknown,
): { name: string; source: PublicOwnerNameSource } | null {
  if (typeof savedDisplayName === "string" && savedDisplayName.trim() !== "") {
    const saved = validateDisplayName(savedDisplayName);
    if (saved.ok) return { name: saved.value, source: "display" };
  }
  if (typeof accountName === "string" && accountName.trim() !== "") {
    const account = validateDisplayName(accountName);
    if (account.ok) return { name: account.value, source: "account" };
  }
  return null;
}
