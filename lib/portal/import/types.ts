export type CsvFile = {
  filename: string;
  text: string;
  bytes: number;
};

export type ImportUpload = {
  platform: string | null;
  file: CsvFile | null;
  reservations: CsvFile | null;
  transactions: CsvFile | null;
};

export type MapperInput = {
  file?: CsvFile | null;
  reservations?: CsvFile | null;
  transactions?: CsvFile | null;
};

/**
 * One Wheelbase transaction that moves payout money (FE-76). Kept per payment so statements can count what
 * Wheelbase actually deposited each month. The fingerprint dedupes re-imports; it leaves out the deposit
 * date so a pending payment is updated in place when it is deposited.
 */
export type MappedPayment = {
  fingerprint: string;
  typeRaw: string;
  txnDate: string | null;
  /** null = pending (Deposit Date 0001-01-01). */
  depositDate: string | null;
  /** Credit - Debit after the importer's rules. Negative for a clawback. */
  payoutCents: number;
  platformFeesCents: number;
};

export type MappedTrip = {
  rowNumber: number;
  externalTripId: string | null;
  externalVehicleId: string | null;
  vin: string | null;
  plate: string | null;
  plateCandidates: string[];
  startAt: string | null;
  endAt: string | null;
  startDate: string | null;
  endDate: string | null;
  status: string | null;
  grossCents: number | null;
  platformFeesCents: number | null;
  payoutCents: number | null;
  taxCents: number | null;
  /** Turo Delivery fee in cents (already inside payoutCents). null = platform has no Delivery column. */
  deliveryCents?: number | null;
  /** Turo tolls + gas + EV charging reimbursements in cents (inside payoutCents). null = unreadable / not parsed. */
  reimbursementCents?: number | null;
  /** Turo Extras / Wheelbase Addon Amount in cents (raw, 0035). null = unreadable / not parsed. */
  extrasCents?: number | null;
  /** Turo Excess distance / Wheelbase Mileage Fee in cents (0041). null = unreadable / not parsed. */
  extraMileageCents?: number | null;
  pendingPayoutCents: number | null;
  hasPending: boolean;
  countsAsIncome: boolean;
  error: string | null;
  /** Wheelbase only: the trip's payment rows (FE-76). Other platforms leave this out. */
  payments?: MappedPayment[];
};

export type ReviewKind = "unknown_type" | "unmatched_booking" | "unparsed";

export type ReviewItem = {
  rowNumber: number | null;
  kind: ReviewKind;
  externalTripId: string | null;
  typeRaw: string | null;
  detail: Record<string, string>;
};

export type MapperSuccess = {
  trips: MappedTrip[];
  reviewItems: ReviewItem[];
};

export type PlatformMapper = {
  platform: string;
  label: string;
  canParse(kind: "single" | "reservations" | "transactions", headers: readonly string[]): boolean;
  parse(input: MapperInput): { ok: true; value: MapperSuccess } | { ok: false; error: string };
};
