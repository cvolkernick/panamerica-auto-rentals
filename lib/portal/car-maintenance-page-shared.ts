/** Client-safe types and labels for the per-car maintenance page. No D1 imports. */

export const SERVICE_TYPES = ["oil", "tires", "brakes", "inspection", "registration", "other"] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

export const INTERVAL_KINDS = ["oil", "tires", "brakes", "inspection", "registration"] as const;
export type IntervalKind = (typeof INTERVAL_KINDS)[number];

export const SERVICE_TYPE_LABELS: Record<ServiceType, string> = {
  oil: "Oil",
  tires: "Tires",
  brakes: "Brakes",
  inspection: "Inspection",
  registration: "Registration",
  other: "Other",
};

export type HistoryEntryJson = {
  key: string;
  source: "service_log" | "maintenance_item" | "expense";
  date: string;
  type: string;
  typeLabel: string;
  mileage: number | null;
  costCents: number | null;
  vendor: string | null;
  notes: string | null;
  receiptUrl: string | null;
};

export type IntervalJson = {
  kind: IntervalKind;
  label: string;
  intervalMiles: number | null;
  intervalDays: number | null;
  lastServiceDate: string | null;
  lastServiceMiles: number | null;
  nextDueDate: string | null;
  nextDueMiles: number | null;
  saved: boolean;
  status: "ok" | "upcoming" | "overdue" | "unset";
};

export type MaintenancePageJson = {
  carId: number;
  today: string;
  from: string | null;
  to: string | null;
  history: HistoryEntryJson[];
  historyTotalCents: number;
  monthTotals: { month: string; totalCents: number }[];
  intervals: IntervalJson[];
  intervalsAvailable: boolean;
  logsAvailable: boolean;
  blocks: {
    id: number;
    carId: number;
    startDate: string;
    endDate: string;
    kind: "service" | "blocked";
    reason: string | null;
    note: string | null;
    maintenanceItemId: number | null;
    source: "admin" | "connector";
    agentName: string | null;
    createdAt: string;
  }[];
  blocksAvailable: boolean;
  currentMiles: number | null;
  upcoming: boolean;
  readOnly: boolean;
};

export type UpcomingCarJson = {
  carId: number;
  upcoming: boolean;
  overdue: boolean;
  reasons: string[];
};
