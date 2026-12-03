/**
 * W-9 tax information, phase 1 (docs/w9.md, migration 0015).
 *
 * Shared by the Worker and the portal pages: field lists, validation, masking. No storage or key
 * handling lives here (see w9-store.ts and w9-crypto.ts), so the browser bundle never sees them.
 */

export const W9_CLASSIFICATIONS = [
  "individual",
  "c_corporation",
  "s_corporation",
  "partnership",
  "trust_estate",
  "llc",
  "other",
] as const;
export type W9Classification = (typeof W9_CLASSIFICATIONS)[number];

export const W9_CLASSIFICATION_LABELS: Record<W9Classification, string> = {
  individual: "Individual / sole proprietor / single-member LLC",
  c_corporation: "C corporation",
  s_corporation: "S corporation",
  partnership: "Partnership",
  trust_estate: "Trust / estate",
  llc: "LLC (taxed as C corporation, S corporation, or partnership)",
  other: "Other",
};

export const W9_LLC_TAX_CODES = ["C", "S", "P"] as const;
export type W9LlcTaxCode = (typeof W9_LLC_TAX_CODES)[number];

export type W9TinType = "ssn" | "ein";

/** Everything that is encrypted at rest. tin is exactly 9 digits. */
export type W9Payload = {
  legalName: string;
  businessName: string | null;
  classification: W9Classification;
  llcTaxCode: W9LlcTaxCode | null;
  otherClassification: string | null;
  address1: string;
  address2: string | null;
  city: string;
  state: string;
  zip: string;
  tinType: W9TinType;
  tin: string;
  /** Typed name for the Part II certification. */
  signatureName: string;
  certifiedAt: string;
};

/** What the person sees about their own W-9: every field except the full tax ID. */
export type W9SelfJson = Omit<W9Payload, "tin"> & {
  tinLast4: string;
  tinMasked: string;
  submittedAt: string;
  updatedAt: string;
};

/** Admin detail: the full record, tax ID included. Never used in a list response. */
export type W9AdminDetailJson = W9SelfJson & { accountId: number; tin: string; tinFormatted: string };

/** Admin list row: status only. No tax ID beyond the last 4, no name or address from the form. */
export type W9AdminListRow = {
  accountId: number;
  name: string;
  email: string;
  roles: { owner: boolean; manager: boolean; admin: boolean };
  onFile: boolean;
  tinType: W9TinType | null;
  tinLast4: string | null;
  submittedAt: string | null;
  updatedAt: string | null;
};

export const US_STATES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
  "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM",
  "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA",
  "WV", "WI", "WY", "AS", "GU", "MP", "PR", "VI", "AA", "AE", "AP",
] as const;

export function maskTin(tinType: W9TinType, last4: string): string {
  return tinType === "ssn" ? `***-**-${last4}` : `**-***${last4}`;
}

export function formatTin(tinType: W9TinType, tin: string): string {
  return tinType === "ssn" ? `${tin.slice(0, 3)}-${tin.slice(3, 5)}-${tin.slice(5)}` : `${tin.slice(0, 2)}-${tin.slice(2)}`;
}

type Parsed = { ok: true; value: Omit<W9Payload, "certifiedAt"> } | { ok: false; fields: Record<string, string> };

function text(record: Record<string, unknown>, key: string, max: number): string | null | undefined {
  const raw = record[key];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const value = raw.replace(/\s+/g, " ").trim();
  if (!value) return null;
  if (value.length > max) return undefined;
  return value;
}

/**
 * Validates a W-9 submission. Error messages never echo the tax ID back.
 * Requires certify === true (the Part II certification).
 */
export function parseW9Submission(input: unknown): Parsed {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, fields: { body: "Send the W-9 fields as a JSON object." } };
  }
  const record = input as Record<string, unknown>;
  const fields: Record<string, string> = {};

  const legalName = text(record, "legalName", 200);
  if (!legalName) fields.legalName = "Enter the name shown on your income tax return.";
  const businessName = text(record, "businessName", 200);
  if (businessName === undefined) fields.businessName = "Business name must be 200 characters or fewer.";

  const classification = record.classification;
  const isClass = typeof classification === "string" && (W9_CLASSIFICATIONS as readonly string[]).includes(classification);
  if (!isClass) fields.classification = "Choose a federal tax classification.";
  let llcTaxCode: W9LlcTaxCode | null = null;
  if (classification === "llc") {
    const code = typeof record.llcTaxCode === "string" ? record.llcTaxCode.trim().toUpperCase() : "";
    if ((W9_LLC_TAX_CODES as readonly string[]).includes(code)) llcTaxCode = code as W9LlcTaxCode;
    else fields.llcTaxCode = "Choose how the LLC is taxed: C, S, or P.";
  }
  let otherClassification: string | null = null;
  if (classification === "other") {
    const other = text(record, "otherClassification", 100);
    if (other) otherClassification = other;
    else fields.otherClassification = "Describe the tax classification.";
  }

  const address1 = text(record, "address1", 200);
  if (!address1) fields.address1 = "Enter the street address.";
  const address2 = text(record, "address2", 200);
  if (address2 === undefined) fields.address2 = "Address line 2 must be 200 characters or fewer.";
  const city = text(record, "city", 100);
  if (!city) fields.city = "Enter the city.";
  const stateRaw = text(record, "state", 2);
  const state = stateRaw ? stateRaw.toUpperCase() : null;
  if (!state || !(US_STATES as readonly string[]).includes(state)) fields.state = "Choose a state.";
  const zipRaw = typeof record.zip === "string" ? record.zip.trim() : "";
  const zip = /^\d{5}(-\d{4})?$/.test(zipRaw) ? zipRaw : null;
  if (!zip) fields.zip = "Enter a 5-digit ZIP code, or ZIP+4.";

  const tinType = record.tinType;
  if (tinType !== "ssn" && tinType !== "ein") fields.tinType = "Choose SSN or EIN.";
  const tinRaw = typeof record.tin === "string" ? record.tin.replace(/[\s-]/g, "") : "";
  const tin = /^\d{9}$/.test(tinRaw) ? tinRaw : null;
  if (!tin) fields.tin = "Enter the 9-digit tax ID. Dashes are optional.";

  const signatureName = text(record, "signatureName", 200);
  if (!signatureName) fields.signatureName = "Type your name to sign.";
  if (record.certify !== true) fields.certify = "Confirm the certification to submit.";

  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return {
    ok: true,
    value: {
      legalName: legalName as string,
      businessName: businessName ?? null,
      classification: classification as W9Classification,
      llcTaxCode,
      otherClassification,
      address1: address1 as string,
      address2: address2 ?? null,
      city: city as string,
      state: state as string,
      zip: zip as string,
      tinType: tinType as W9TinType,
      tin: tin as string,
      signatureName: signatureName as string,
    },
  };
}
