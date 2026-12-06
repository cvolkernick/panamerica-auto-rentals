/**
 * Pure helpers for the admin transfer screens (car history slice C). The screens only call the A2 routes:
 * reconcile (dry run), transfer-owner, transfer-manager, retire and the owner repayment routes. There is no
 * override or waiver anywhere: a blocked dry run can only be cleared by fixing what it lists.
 */
import { formatMonthLabel, formatUsdFromCents } from "./ledger";

export type TransferAction = "transfer-owner" | "transfer-manager" | "retire";

export const TRANSFER_ACTIONS: { value: TransferAction; label: string; confirm: string }[] = [
  { value: "transfer-owner", label: "Transfer owner", confirm: "Confirm owner transfer" },
  { value: "transfer-manager", label: "Transfer manager", confirm: "Confirm manager transfer" },
  { value: "retire", label: "Retire car", confirm: "Confirm retirement" },
];

export type PlanIssue = { code: string; message: string } & Record<string, unknown>;

export type PlanSnapshot = {
  role: "owner" | "manager";
  partyId: number;
  windowStart: string;
  windowEnd: string;
  closedThroughMonth: string;
  carNetCents: number;
  poolBalanceCents: number;
  incomeCents: number;
  expenseCents: number;
  feeCents: number;
  payoutsCents: number;
};

export type TransferPlanJson = {
  ok: boolean;
  action: TransferAction;
  carId: number;
  date: string;
  closedThroughMonth: string;
  blockers: PlanIssue[];
  warnings: PlanIssue[];
  snapshots: PlanSnapshot[];
  done?: boolean;
};

export type StraddleTrip = { id: number; externalTripId: string; startDate: string; endDate: string | null; status: string };

/** `<input type="month">` gives YYYY-MM; the routes take the month start only. Anything else is null. */
export function monthStartFromInput(value: string): string | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  if (year < 2000 || year > 2100) return null;
  return `${value}-01`;
}

/** The latest month an effective date may use: the current Eastern month (the 1st must have arrived). */
export function latestMonth(today: string): string {
  return today.slice(0, 7);
}

/** One readable detail line for a blocker, from the fields the route returns with it. */
export function blockerDetail(issue: PlanIssue): string | null {
  const balance = typeof issue.balanceCents === "number" ? issue.balanceCents : null;
  const owed = typeof issue.endingOwedCents === "number" ? issue.endingOwedCents : null;
  const through = typeof issue.throughMonth === "string" ? ` through ${formatMonthLabel(issue.throughMonth)}` : "";
  if (issue.code === "owner_balance_not_zero" && balance !== null) {
    return balance > 0
      ? `Owed to the owner${through}: ${formatUsdFromCents(balance)}.`
      : `Owner shortfall${through}: ${formatUsdFromCents(-balance)}. It clears only through an owner repayment.`;
  }
  if (issue.code === "manager_balance_not_zero" && owed !== null) {
    return `Manager balance${through}: ${formatUsdFromCents(owed)}.`;
  }
  if (issue.code === "date_in_future" && typeof issue.latest === "string") {
    return `Latest allowed: ${issue.latest}.`;
  }
  if (issue.code === "date_not_after_current_segment" && typeof issue.segmentStart === "string") {
    return `Current segment starts ${issue.segmentStart}.`;
  }
  if (issue.code === "rows_after_retire_date") {
    const parts = (["trips", "expenses", "ledger"] as const)
      .map((key) => (typeof issue[key] === "number" && (issue[key] as number) > 0 ? `${issue[key]} ${key}` : null))
      .filter(Boolean);
    return parts.length ? `${parts.join(", ")} on or after the date.` : null;
  }
  return null;
}

export function straddleTrips(issue: PlanIssue): StraddleTrip[] {
  return Array.isArray(issue.trips) ? (issue.trips as StraddleTrip[]) : [];
}

export type RepaymentLine = {
  id: number;
  kind: "owner_repayment_received" | "owner_repayment_reversal";
  receivedDate: string;
  amountCents: number;
  carId: number | null;
  methodNote: string;
  reversesId: number | null;
  reversed: boolean;
  hasReceipt: boolean;
  fileId?: number | null;
  createdAt?: string;
};

/** A received entry that has not been reversed can be reversed once; a reversal cannot be reversed. */
export function canReverse(line: RepaymentLine): boolean {
  return line.kind === "owner_repayment_received" && !line.reversed;
}

export function repaymentStatus(line: RepaymentLine): string {
  if (line.kind === "owner_repayment_reversal") return `Reversal of #${line.reversesId}`;
  return line.reversed ? "Reversed" : "Received";
}

const NOTE_MAX = 120;

/** Same rules as the route (owner-repayments.ts): required, 120 characters, no runs of 5+ digits. */
export function repaymentNoteError(note: string): string | null {
  const text = note.trim();
  if (!text) return "Say how it was paid (for example: Zelle, check, cash). Required.";
  if (text.length > NOTE_MAX) return `Keep the note to ${NOTE_MAX} characters.`;
  if (/\d{5,}/.test(text)) return "Leave out account or card numbers (no runs of 5 or more digits).";
  return null;
}
