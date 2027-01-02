/**
 * Optional portal phone numbers. Stored as E.164. A 10-digit US number, or 11 digits starting
 * with 1, gets +1. A leading + keeps the given country code. Anything else is refused.
 */

export const PHONE_INVALID = "Enter a valid phone number, such as (305) 555\u20110100.";

const E164 = /^\+[1-9]\d{7,14}$/;
const NANP = /^[2-9]\d{2}[2-9]\d{6}$/;

export type PhoneParse = { ok: true; value: string | null } | { ok: false; error: string };

/** Trim, treat blank as no number, and normalize to E.164. */
export function parsePhone(raw: unknown): PhoneParse {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: PHONE_INVALID };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (/[A-Za-z]/.test(trimmed)) return { ok: false, error: PHONE_INVALID };

  const hadPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 0) return { ok: false, error: PHONE_INVALID };

  let e164: string;
  if (hadPlus) {
    e164 = `+${digits}`;
  } else if (digits.length === 10) {
    e164 = `+1${digits}`;
  } else if (digits.length === 11 && digits.startsWith("1")) {
    e164 = `+${digits}`;
  } else {
    return { ok: false, error: PHONE_INVALID };
  }

  if (!E164.test(e164)) return { ok: false, error: PHONE_INVALID };
  if (e164.startsWith("+1")) {
    const national = e164.slice(2);
    if (national.length !== 10 || !NANP.test(national)) return { ok: false, error: PHONE_INVALID };
  }
  return { ok: true, value: e164 };
}

/** Display a stored E.164 number. US numbers use (NXX) NXX-XXXX; others stay E.164. */
export function formatPhoneDisplay(e164: string | null | undefined): string {
  if (!e164) return "";
  if (e164.startsWith("+1") && e164.length === 12) {
    const n = e164.slice(2);
    return `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`;
  }
  return e164;
}
