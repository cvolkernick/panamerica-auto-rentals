import type { PortalEnv } from "../env";

export const NOT_AVAILABLE_MESSAGE = "Connection not available, contact management to subscribe.";
export const UNAVAILABLE_MESSAGE = "Live vehicle data is temporarily unavailable.";

export type TelemetryFreshness = "fresh" | "stale" | "offline";

export type TelemetryValue<T> = {
  value: T;
  timestamp: string;
  freshness: TelemetryFreshness;
};

/** Historical diagnostic report. Never used to determine device freshness. */
export type TelemetryStoredCodes = {
  reportedAt: string;
  codes: string[];
};

export type TelemetryLocation = {
  latitude: number;
  longitude: number;
  timestamp: string;
  freshness: TelemetryFreshness;
};

export type TelemetrySignals = {
  odometerMiles: TelemetryValue<number> | null;
  fuelPercent: TelemetryValue<number> | null;
  batteryVolts: TelemetryValue<number> | null;
  coolantTempF: TelemetryValue<number> | null;
  distanceWithMilMiles: TelemetryValue<number> | null;
  distanceSinceDtcClearMiles: TelemetryValue<number> | null;
  storedCodes: TelemetryStoredCodes | null;
};

export type VehicleTelemetryPayload =
  | {
      status: "not_available";
      message: typeof NOT_AVAILABLE_MESSAGE;
    }
  | {
      status: "unavailable";
      provider: string;
      message: string;
    }
  | {
      status: "ok";
      provider: string;
      fetchedAt: string;
      lastSeen: { timestamp: string; freshness: TelemetryFreshness } | null;
      signals: TelemetrySignals;
      location?: TelemetryLocation | null;
    };

export type CarIntegrationRow = {
  id: number;
  car_id: number;
  provider: string;
  external_id: string;
  enabled: number;
  owner_location: number;
  settings_json: string | null;
  created_at: string;
  updated_at: string;
};

export type FetchTelemetryOptions = {
  externalId: string;
  includeLocation: boolean;
  env: PortalEnv;
  now?: Date;
  fetchImpl?: typeof fetch;
};

export interface TelemetryProvider {
  readonly name: string;
  fetchTelemetry(options: FetchTelemetryOptions): Promise<VehicleTelemetryPayload>;
}

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const OFFLINE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function computeFreshness(timestampIso: string, now: Date = new Date()): TelemetryFreshness {
  const parsed = Date.parse(timestampIso);
  if (!Number.isFinite(parsed)) return "offline";
  const ageMs = Math.max(0, now.getTime() - parsed);
  if (ageMs > OFFLINE_AFTER_MS) return "offline";
  if (ageMs > STALE_AFTER_MS) return "stale";
  return "fresh";
}
