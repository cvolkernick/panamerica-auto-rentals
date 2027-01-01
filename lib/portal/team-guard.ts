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

/** Mask emails, phone numbers, and account-like digit runs in team-visible free text. */
export function redactTeamText(text: string): string {
  return text.replace(EMAIL_GLOBAL, "[redacted]").replace(PHONE_GLOBAL, "[redacted]").replace(ACCOUNT_DIGITS, "[redacted]");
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

