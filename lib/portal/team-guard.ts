/**
 * Shared checks for expense writes made through the team connector: the direct full-token route
 * and the approved batch route use the same ones, so they cannot drift.
 */
import { MAX_ENTRY_CENTS } from "./team-store";
import type { ExpenseWrite, FieldErrors } from "./validate";

const EMAIL_LIKE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_LIKE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const EMAIL_GLOBAL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_GLOBAL = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;
const ACCOUNT_DIGITS = /\d{8,}/g;

/** Notes are for receipts and vendors. Refuse anything that looks like a person's email or phone. */
export function noteLooksLikePii(note: string | null | undefined): boolean {
  if (!note) return false;
  return EMAIL_LIKE.test(note) || PHONE_LIKE.test(note);
}

const GROUPED_DIGITS = /\d+(?:[ -]+\d+)+/g;
// Keep dates and monetary amounts separate from neighboring digit groups.
const DATE_OR_MONEY = new RegExp(
  [
    /(?<![\d-])\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d-])/.source,
    /(?<![\d/-])(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])-\d{4}(?![\d/-])/.source,
    /(?<![\d.])\$\s?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?(?!\d)/.source,
    /(?<![\d.])(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?!\d)/.source,
  ].join("|"),
  "g"
);

/** Mask emails, phone numbers, and account-like digit runs in team-visible free text. */
export function redactTeamText(text: string): string {
  const withoutEmails = text.replace(EMAIL_GLOBAL, "[redacted]");
  const maskDigits = (part: string): string =>
    part
      .replace(GROUPED_DIGITS, (match) => (match.replace(/[^0-9]/g, "").length >= 8 ? "[redacted]" : match))
      .replace(PHONE_GLOBAL, "[redacted]")
      .replace(ACCOUNT_DIGITS, "[redacted]");

  let result = "";
  let last = 0;
  for (const match of withoutEmails.matchAll(DATE_OR_MONEY)) {
    const start = match.index ?? 0;
    result += maskDigits(withoutEmails.slice(last, start)) + match[0];
    last = start + match[0].length;
  }
  return result + maskDigits(withoutEmails.slice(last));
}

export function expenseGuard(value: Partial<ExpenseWrite>): FieldErrors | null {
  if (value.amountCents !== undefined && value.amountCents > MAX_ENTRY_CENTS) {
    return { amountCents: `At most ${MAX_ENTRY_CENTS} cents per entry.` };
  }
  if (value.category === "commission") {
    return {
      category:
        "The management fee is figured by the statement from trip income. The connector does not book commission expenses.",
    };
  }
  if (noteLooksLikePii(value.note)) {
    return { note: "Leave out emails and phone numbers. Notes are for the vendor and what the expense was." };
  }
  return null;
}

