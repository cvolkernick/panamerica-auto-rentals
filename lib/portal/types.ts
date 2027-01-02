import type { ExpenseCategory } from "./expenses";
import type { LedgerType } from "./ledger";
import type { CarRoi } from "./roi";

export type OwnerJson = {
  id: number;
  name: string;
  email: string;
  /** Effective admin: stored flag, or the email is listed in ADMIN_EMAILS. */
  isAdmin: boolean;
  /** The owners.is_admin column. The admin form edits this. */
  storedAdmin: boolean;
  /** One-time 50% off first-month management fee promo calendar month (YYYY-MM), or null. */
  promoFirstMonth: string | null;
  /** 0046: rolling 30-day 50% promo start date (YYYY-MM-DD), or null. When set, it governs instead of promoFirstMonth. */
  promoStartDate: string | null;
  createdAt: string;
};

export type LedgerEntryJson = {
  id: number;
  carId: number;
  entryDate: string;
  type: LedgerType;
  amountCents: number;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: number;
  /** The expense's receipt or invoice file, or null. Opened through /api/portal/files/:id. */
  receipt?: { id: number; name: string; type: string; sizeBytes: number } | null;
};

export type LedgerTotalsJson = {
  incomeCents: number;
  deductionCents: number;
  netCents: number;
};

export type ExpenseJson = {
  id: number;
  carId: number;
  entryDate: string;
  category: ExpenseCategory;
  amountCents: number;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: number;
  /** The expense's receipt or invoice file, or null. Opened through /api/portal/files/:id. */
  receipt?: { id: number; name: string; type: string; sizeBytes: number } | null;
};

export type MoneyTotalsJson = {
  payoutCents: number;
  taxCents: number | null;
  /** Admin and manager only. Owner reports omit delivery. */
  deliveryCents?: number;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  grossCents: number | null;
  /** Admin and manager only. Owner reports omit platform fees (income is already net). */
  platformFeesCents?: number | null;
  /** Admin and manager only. Owner reports hide pending deposits. */
  pendingPayoutCents?: number;
  pendingTripCount?: number;
};

export type MoneyTripJson = {
  id: number;
  platform: string;
  externalTripId: string;
  /** Admin and manager only. Owner reports keep dates, not clock times. */
  startAt?: string | null;
  endAt?: string | null;
  startDate: string;
  endDate: string | null;
  status: string;
  countsAsIncome: boolean;
  grossCents: number | null;
  /** Admin and manager only. */
  platformFeesCents?: number | null;
  payoutCents: number;
  taxCents: number | null;
  deliveryCents?: number | null;
  extraMileageCents?: number;
  pendingPayoutCents?: number | null;
  hasPending?: boolean;
};

export type MoneyReportJson = {
  month: string;
  attribution: string;
  monthTotals: MoneyTotalsJson;
  toDate: MoneyTotalsJson;
  allTime: MoneyTotalsJson;
  platforms: {
    platform: string;
    payoutCents: number;
    taxCents: number | null;
    deliveryCents: number;
    incomeCents: number;
  }[];
  trips: MoneyTripJson[];
  expenses: ExpenseJson[];
  /** Admin report only: true when receipt upload is switched on (bucket bound and migration applied). */
  receiptsEnabled?: boolean;
};

export type CarJson = {
  id: number;
  ownerId: number;
  year: number;
  make: string;
  model: string;
  color: string;
  licensePlate: string;
  vin: string;
  createdAt: string;
  updatedAt: string;
  ownerName?: string;
  ownerEmail?: string;
  /** The uploaded car photo (FE-155), or null when the car shows its static fleet-page photo (or none). */
  photo?: { url: string; type: string; sizeBytes: number; sha256: string; version: number; updatedAt: string } | null;
  /** 0047 insurance status (FE-181): active / pending / inactive (shown "Uninsured"), or null when not set. */
  insuranceStatus?: import("./car-insurance").InsuranceStatus | null;
  /** 0047 insurance type (FE-181): liability_only ("Liability Only") / full_coverage ("Liability & Collision"), or null. */
  insuranceType?: import("./car-insurance").InsuranceType | null;
};

/**
 * Owner Each-car payload. Purchase price and ROI stay off admin and manager JSON.
 * roi is null when the owner has not entered a purchase price.
 */
export type OwnerCarJson = CarJson & {
  purchasePriceCents: number | null;
  roi: CarRoi | null;
  /** Lifetime utilization: booked days over days since the ledger start, through today. */
  utilization: import("./utilization").Utilization;
};

/** Every role that applies to the signed-in account. Owner and manager can both be true. */
/** Admin owners list row: the account plus its owner and manager roles (admin-only JSON). */
export type AdminAccountJson = OwnerJson & {
  roles?: { owner: boolean; manager: boolean };
  phone?: string | null;
  smsOptIn?: boolean;
  smsOptInAt?: string | null;
  smsOptOutAt?: string | null;
  smsConsentVersion?: string | null;
  smsConsentSource?: string | null;
};

export type SessionRoles = {
  roles: { admin: boolean; owner: boolean; manager: boolean };
  /** Set only when a managers row has account_id = this account. */
  managerId: number | null;
};

export type SessionJson = {
  email: string;
  owner: OwnerJson;
  csrfToken: string;
  /** Present only when an admin reads the session with ?ownerId= (View as owner preview). */
  viewAs?: { ownerId: number; name: string; readOnly: true };
} & Partial<SessionRoles>;

export type PortalAuth = {
  email: string;
  owner: OwnerJson;
  csrfToken: string;
  devBypass: boolean;
};

export type PortalErrorJson = {
  error: string;
  reason?: string;
  email?: string;
  fields?: Record<string, string>;
};

export type CarStatementJson = Awaited<
  ReturnType<typeof import("./statement-store").carStatement>
>;

type FleetStatementBase = Awaited<ReturnType<typeof import("./statement-store").fleetStatement>>;
/** Fleet statement; each car row also carries 0047 insurance (FE-181), added by the fleet statement routes. */
export type FleetStatementJson = Omit<FleetStatementBase, "cars"> & {
  cars: (FleetStatementBase["cars"][number] & {
    insuranceStatus?: import("./car-insurance").InsuranceStatus | null;
    insuranceType?: import("./car-insurance").InsuranceType | null;
  })[];
  w9OnFile?: boolean;
  w9Required?: boolean;
  ytdPayoutsCents?: number;
  year?: number;
};

export type StatementJson = CarStatementJson["statement"];

export type StatementHistoryJson = CarStatementJson["history"][number];

export type PayoutJson = ReturnType<typeof import("./statement-store").payoutJson>;

export type ManagerLedgerJson = Awaited<ReturnType<typeof import("./manager-ledger").managerLedgerReport>>;

/**
 * Maintenance JSON. User ids are owners.id. No owner name, owner email, or guest data.
 * actorLabel is "Admin", the manager's name, or "connector: <agent>".
 */
export type MaintenanceItemJson = {
  id: number;
  carId: number;
  carLabel: string;
  title: string;
  description: string | null;
  category: import("./maintenance").MaintenanceCategory;
  priority: import("./maintenance").MaintenancePriority;
  rentalImpact: import("./maintenance").MaintenanceImpact;
  status: import("./maintenance").MaintenanceStatus;
  assignedManagerId: number | null;
  assigneeName: string | null;
  /** True when the assignee is set and is not the car's current open manager. */
  assigneeDrift: boolean;
  currentManagerId: number | null;
  currentManagerName: string | null;
  blockedReason: string | null;
  dueDate: string | null;
  scheduledDate: string | null;
  vendor: string | null;
  estimateCents: number | null;
  actualCents: number | null;
  odometerMi: number | null;
  completedDate: string | null;
  resolutionNote: string | null;
  overdue: boolean;
  needsRecord: boolean;
  linkedTotalCents: number;
  source: import("./maintenance").MaintenanceSource;
  agentName: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdByUserId: number;
  updatedByUserId: number;
  ownerApprovalStatus?: OwnerApprovalStatus | null;
  ownerApprovalRequestedAt?: string | null;
  ownerApprovedAt?: string | null;
  ownerDeclinedAt?: string | null;
  ownerDeclineReason?: string | null;
  ownerPaymentConfirmedAt?: string | null;
  approvalRound?: MaintenanceApprovalRoundJson | null;
};

export type ApprovalRoundStatus =
  | "pending_owner"
  | "pending_admin"
  | "approved"
  | "declined"
  | "superseded";

export type MaintenanceApprovalRoundJson = {
  id: number;
  itemId: number;
  revision: number;
  estimateCents: number;
  ownerId: number;
  status: ApprovalRoundStatus;
  submittedBy: number;
  ownerDecidedBy: number | null;
  ownerDecidedAt: string | null;
  adminDecidedBy: number | null;
  adminDecidedAt: string | null;
  declineReason: string | null;
  createdAt: string;
};

export type AdminMaintenanceApprovalJson = {
  id: number;
  carId: number;
  carLabel: string;
  title: string;
  description: string | null;
  category: import("./maintenance").MaintenanceCategory;
  priority: import("./maintenance").MaintenancePriority;
  rentalImpact: import("./maintenance").MaintenanceImpact;
  maintenanceStatus: import("./maintenance").MaintenanceStatus;
  vendor: string | null;
  estimateCents: number;
  actualCents: number | null;
  linkedTotalCents: number;
  dueDate: string | null;
  scheduledDate: string | null;
  managerName: string | null;
  revision: number;
  roundStatus: ApprovalRoundStatus;
  ownerApprovedAt: string | null;
  adminDecidedAt: string | null;
  declineReason: string | null;
  createdAt: string;
  version: number;
  files?: import("./maintenance-files").MaintenanceItemFileJson[];
};

export type AdminMaintenanceApprovalListJson = {
  thresholdCents: number;
  pending: AdminMaintenanceApprovalJson[];
  history: AdminMaintenanceApprovalJson[];
};

export type OwnerApprovalStatus =
  | "pending_owner"
  | "pending_admin"
  | "approved"
  | "declined"
  | "owner_declined"
  | "pending_admin_payment"
  | "paid_ready";

export type MaintenanceApprovalSettingsJson = {
  ownerApprovalThresholdCents: number;
  defaultOwnerApprovalThresholdCents: number;
  updatedAt: string | null;
  updatedBy: number | null;
};

export type OwnerMaintenanceApprovalJson = {
  id: number;
  carId: number;
  carLabel: string;
  title: string;
  description: string | null;
  category: import("./maintenance").MaintenanceCategory;
  priority: import("./maintenance").MaintenancePriority;
  rentalImpact: import("./maintenance").MaintenanceImpact;
  maintenanceStatus: import("./maintenance").MaintenanceStatus;
  vendor: string | null;
  estimateCents: number | null;
  dueDate: string | null;
  scheduledDate: string | null;
  managerName: string | null;
  approvalStatus: OwnerApprovalStatus;
  requestedAt: string;
  approvedAt: string | null;
  declinedAt: string | null;
  declineReason: string | null;
  paymentConfirmedAt: string | null;
  revision?: number;
  version: number;
  /** Active files attached to the maintenance item, so the owner can open the quote. */
  files?: import("./maintenance-files").MaintenanceItemFileJson[];
};

export type OwnerMaintenanceApprovalListJson = {
  thresholdCents: number;
  pending: OwnerMaintenanceApprovalJson[];
  history: OwnerMaintenanceApprovalJson[];
};

export type MaintenanceEventJson = {
  id: number;
  at: string;
  actorType: import("./maintenance").MaintenanceActorType;
  actorUserId: number;
  actorLabel: string;
  actorManagerId: number | null;
  agentName: string | null;
  action: import("./maintenance").MaintenanceAction;
  fromStatus: import("./maintenance").MaintenanceStatus | null;
  toStatus: import("./maintenance").MaintenanceStatus | null;
  changes: Record<string, [unknown, unknown]> | null;
  noteText: string | null;
  linkId: number | null;
};

export type MaintenanceLinkJson = {
  id: number;
  itemId: number;
  linkType: import("./maintenance").MaintenanceLinkType;
  targetId: number;
  documentKind: import("./maintenance").MaintenanceDocumentKind;
  snapshotCents: number;
  snapshotDate: string;
  /** Live amount, or null when the target is gone. */
  amountCents: number | null;
  date: string | null;
  /** manager_reimbursements.status. Null for other link types. */
  status: string | null;
  requestStatus: string | null;
  decision: string | null;
  hasFile: boolean;
  /** Set only when the viewer may open the file. Maintenance grants no extra receipt access. */
  fileUrl: string | null;
  missing: boolean;
  createdAt: string;
  createdByUserId: number;
  unlinkedAt: string | null;
  unlinkedByUserId: number | null;
};

export type MaintenanceSummaryJson = import("./maintenance").MaintenanceSummary;

export type MaintenanceListJson = {
  items: MaintenanceItemJson[];
  summary: MaintenanceSummaryJson;
  truncated: boolean;
  /** Per-car lists only: the car's current active manager, used as the create form default. */
  currentManagerId?: number | null;
  currentManagerName?: string | null;
};

export type MaintenanceDetailJson = {
  item: MaintenanceItemJson;
  events: MaintenanceEventJson[];
  links: MaintenanceLinkJson[];
  linkedTotalCents: number;
  /** Active quote/invoice/statement attachments (migration 0048). Empty before 0048. */
  files?: import("./maintenance-files").MaintenanceItemFileJson[];
  /** false before migration 0048 is applied. */
  filesAvailable?: boolean;
};
