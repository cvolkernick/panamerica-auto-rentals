import type { PortalEnv } from "../env";
import { personalSign } from "./eth-sign";
import {
  UNAVAILABLE_MESSAGE,
  computeFreshness,
  type FetchTelemetryOptions,
  type TelemetryLocation,
  type TelemetryProvider,
  type TelemetrySignals,
  type TelemetryStoredCodes,
  type TelemetryValue,
  type VehicleTelemetryPayload,
} from "./types";

const AUTH_BASE = "https://auth.dimo.zone";
const TOKEN_EXCHANGE_URL = "https://token-exchange-api.dimo.zone/v1/tokens/exchange";
const TELEMETRY_URL = "https://telemetry-api.dimo.zone/query";
const VEHICLE_NFT_CONTRACT = "0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF";

export const DIMO_ADMIN_PRIVILEGES = [1, 3, 4] as const;
export const DIMO_OWNER_PRIVILEGES = [1] as const;

const HTTP_TIMEOUT_MS = 8_000;
const TELEMETRY_CACHE_TTL_MS = 120_000;
const DEFAULT_DEV_JWT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_VEHICLE_JWT_TTL_MS = 8 * 60 * 1000;
const DEV_JWT_SKEW_MS = 60_000;
const VEHICLE_JWT_SKEW_MS = 30_000;

const KM_TO_MILES = 0.621371;

type CachedToken = { token: string; expiresAtMs: number };
type CachedTelemetry = { payload: VehicleTelemetryPayload; expiresAtMs: number };

const devJwtCache = new Map<string, CachedToken>();
const vehicleJwtCache = new Map<string, CachedToken>();
const telemetryCache = new Map<string, CachedTelemetry>();

export function clearDimoCaches(): void {
  devJwtCache.clear();
  vehicleJwtCache.clear();
  telemetryCache.clear();
}

function parseJwtExpMs(jwt: string, fallbackMs: number, nowMs: number, skewMs: number): number {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return nowMs + fallbackMs;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded)) as { exp?: unknown };
    if (typeof decoded.exp === "number" && Number.isFinite(decoded.exp)) {
      return Math.max(nowMs + 5_000, decoded.exp * 1000 - skewMs);
    }
  } catch {
    // Fall back to default TTL
  }
  return nowMs + fallbackMs;
}

class DimoHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      throw new DimoHttpError(response.status, `dimo_http_${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function readDimoCreds(env: PortalEnv): { clientId: string; apiKey: string; redirectUri: string } | null {
  const clientId = (env.DIMO_CLIENT_ID ?? "").trim();
  const apiKey = (env.DIMO_API_KEY ?? "").trim();
  const redirectUri = (env.DIMO_REDIRECT_URI ?? "").trim();
  if (!clientId || !apiKey || !redirectUri) return null;
  return { clientId, apiKey, redirectUri };
}

async function getDeveloperJwt(
  creds: { clientId: string; apiKey: string; redirectUri: string },
  nowMs: number,
  fetchImpl: typeof fetch,
  forceRefresh = false
): Promise<string> {
  const key = `${creds.clientId}|${creds.redirectUri}`;
  if (!forceRefresh) {
    const hit = devJwtCache.get(key);
    if (hit && hit.expiresAtMs > nowMs) return hit.token;
  }

  const challengeBody = new URLSearchParams({
    client_id: creds.clientId,
    domain: creds.redirectUri,
    scope: "openid email",
    response_type: "code",
    address: creds.clientId,
  });

  const challenge = (await fetchJsonWithTimeout(fetchImpl, `${AUTH_BASE}/auth/web3/generate_challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: challengeBody.toString(),
  })) as { challenge?: string; state?: string };

  if (!challenge?.challenge || !challenge?.state) {
    throw new Error("dimo_challenge_invalid");
  }

  const signature = personalSign(challenge.challenge, creds.apiKey);

  const submitBody = new URLSearchParams({
    client_id: creds.clientId,
    domain: creds.redirectUri,
    state: challenge.state,
    signature,
    grant_type: "authorization_code",
  });

  const submitted = (await fetchJsonWithTimeout(fetchImpl, `${AUTH_BASE}/auth/web3/submit_challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: submitBody.toString(),
  })) as { access_token?: string };

  if (!submitted?.access_token) {
    throw new Error("dimo_submit_no_token");
  }

  const expiresAtMs = parseJwtExpMs(submitted.access_token, DEFAULT_DEV_JWT_TTL_MS, nowMs, DEV_JWT_SKEW_MS);
  devJwtCache.set(key, { token: submitted.access_token, expiresAtMs });
  return submitted.access_token;
}

async function getVehicleJwt(
  creds: { clientId: string; apiKey: string; redirectUri: string },
  tokenId: number,
  privileges: readonly number[],
  nowMs: number,
  fetchImpl: typeof fetch,
  forceRefresh = false
): Promise<string> {
  const key = `${creds.clientId}:${tokenId}:${privileges.join(",")}`;
  if (!forceRefresh) {
    const hit = vehicleJwtCache.get(key);
    if (hit && hit.expiresAtMs > nowMs) return hit.token;
  }

  const exchangeOnce = async (refreshDev: boolean): Promise<string> => {
    const devJwt = await getDeveloperJwt(creds, nowMs, fetchImpl, refreshDev);
    const exchanged = (await fetchJsonWithTimeout(fetchImpl, TOKEN_EXCHANGE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${devJwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nftContractAddress: VEHICLE_NFT_CONTRACT,
        privileges: [...privileges],
        tokenId,
      }),
    })) as { token?: string; access_token?: string };
    const vjwt = exchanged?.token ?? exchanged?.access_token;
    if (!vjwt) throw new Error("dimo_exchange_no_token");
    return vjwt;
  };

  let vjwt: string;
  try {
    vjwt = await exchangeOnce(forceRefresh);
  } catch (err) {
    if (err instanceof DimoHttpError && err.status === 401 && !forceRefresh) {
      devJwtCache.delete(`${creds.clientId}|${creds.redirectUri}`);
      vjwt = await exchangeOnce(true);
    } else {
      throw err;
    }
  }

  const expiresAtMs = parseJwtExpMs(vjwt, DEFAULT_VEHICLE_JWT_TTL_MS, nowMs, VEHICLE_JWT_SKEW_MS);
  vehicleJwtCache.set(key, { token: vjwt, expiresAtMs });
  return vjwt;
}

function buildTelemetryQuery(includeLocation: boolean): string {
  const locationField = includeLocation
    ? "currentLocationCoordinates { timestamp value { latitude longitude } }"
    : "";
  return `query Latest($tokenId: Int!) {
    signalsLatest(tokenId: $tokenId) {
      lastSeen
      powertrainTransmissionTravelledDistance { value timestamp }
      powertrainFuelSystemRelativeLevel { value timestamp }
      lowVoltageBatteryCurrentVoltage { value timestamp }
      powertrainCombustionEngineECT { value timestamp }
      obdDistanceWithMIL { value timestamp }
      obdDistanceSinceDTCClear { value timestamp }
      obdDTCList { value timestamp }
      ${locationField}
    }
  }`;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

type RawSignalNode = { value?: unknown; timestamp?: unknown } | null | undefined;
type RawLocationNode = {
  timestamp?: unknown;
  value?: { latitude?: unknown; longitude?: unknown } | null;
} | null | undefined;

function parseNumericSignal(
  node: RawSignalNode,
  now: Date,
  transform?: (n: number) => number
): TelemetryValue<number> | null {
  if (!node || typeof node !== "object") return null;
  const ts = typeof node.timestamp === "string" && node.timestamp.trim() ? node.timestamp.trim() : null;
  if (!ts) return null;
  const raw = typeof node.value === "number" ? node.value : typeof node.value === "string" ? Number(node.value) : NaN;
  if (!Number.isFinite(raw)) return null;
  const value = transform ? transform(raw) : round1(raw);
  return {
    value,
    timestamp: ts,
    freshness: computeFreshness(ts, now),
  };
}

function parseStoredCodes(node: RawSignalNode): TelemetryStoredCodes | null {
  if (!node || typeof node !== "object") return null;
  const ts = typeof node.timestamp === "string" && node.timestamp.trim() ? node.timestamp.trim() : null;
  if (!ts) return null;
  if (typeof node.value !== "string") return null;
  const trimmed = node.value.trim();
  if (!trimmed || trimmed === "[]" || trimmed.toLowerCase() === "null" || trimmed.toLowerCase() === "none") {
    return null;
  }
  let codes: string[];
  try {
    const parsed: unknown = trimmed.startsWith("[") ? JSON.parse(trimmed) : null;
    codes = Array.isArray(parsed)
      ? parsed.map((item) => String(item ?? "").trim()).filter(Boolean)
      : trimmed.split(/[\s,;]+/).filter(Boolean);
  } catch {
    codes = trimmed.split(/[\s,;[\]"]+/).filter(Boolean);
  }
  return codes.length > 0 ? { reportedAt: ts, codes } : null;
}

function parseLocation(node: RawLocationNode, now: Date): TelemetryLocation | null {
  if (!node || typeof node !== "object") return null;
  const ts = typeof node.timestamp === "string" && node.timestamp.trim() ? node.timestamp.trim() : null;
  if (!ts) return null;
  const lat = typeof node.value?.latitude === "number" ? node.value.latitude : NaN;
  const lon = typeof node.value?.longitude === "number" ? node.value.longitude : NaN;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return {
    latitude: lat,
    longitude: lon,
    timestamp: ts,
    freshness: computeFreshness(ts, now),
  };
}

function normalizeSignalsLatest(
  latest: Record<string, unknown>,
  includeLocation: boolean,
  now: Date
): VehicleTelemetryPayload {
  const signals: TelemetrySignals = {
    odometerMiles: parseNumericSignal(
      latest.powertrainTransmissionTravelledDistance as RawSignalNode,
      now,
      (km) => round1(km * KM_TO_MILES)
    ),
    fuelPercent: parseNumericSignal(latest.powertrainFuelSystemRelativeLevel as RawSignalNode, now),
    batteryVolts: parseNumericSignal(latest.lowVoltageBatteryCurrentVoltage as RawSignalNode, now),
    coolantTempF: parseNumericSignal(
      latest.powertrainCombustionEngineECT as RawSignalNode,
      now,
      (c) => round1((c * 9) / 5 + 32)
    ),
    distanceWithMilMiles: parseNumericSignal(
      latest.obdDistanceWithMIL as RawSignalNode,
      now,
      (km) => round1(km * KM_TO_MILES)
    ),
    distanceSinceDtcClearMiles: parseNumericSignal(
      latest.obdDistanceSinceDTCClear as RawSignalNode,
      now,
      (km) => round1(km * KM_TO_MILES)
    ),
    storedCodes: parseStoredCodes(latest.obdDTCList as RawSignalNode),
  };

  const location = includeLocation
    ? parseLocation(latest.currentLocationCoordinates as RawLocationNode, now)
    : undefined;

  const candidateTimestamps = [
    typeof latest.lastSeen === "string" && latest.lastSeen.trim() ? latest.lastSeen.trim() : null,
    signals.odometerMiles?.timestamp ?? null,
    signals.fuelPercent?.timestamp ?? null,
    signals.batteryVolts?.timestamp ?? null,
    signals.coolantTempF?.timestamp ?? null,
    signals.distanceWithMilMiles?.timestamp ?? null,
    signals.distanceSinceDtcClearMiles?.timestamp ?? null,
    location?.timestamp ?? null,
  ].filter((t): t is string => t !== null && Number.isFinite(Date.parse(t)));

  let lastSeen: { timestamp: string; freshness: ReturnType<typeof computeFreshness> } | null = null;
  if (candidateTimestamps.length > 0) {
    candidateTimestamps.sort((a, b) => Date.parse(b) - Date.parse(a));
    const latestTs = candidateTimestamps[0];
    lastSeen = { timestamp: latestTs, freshness: computeFreshness(latestTs, now) };
  }

  const base = {
    status: "ok" as const,
    provider: "dimo",
    fetchedAt: now.toISOString(),
    lastSeen,
    signals,
  };

  return includeLocation ? { ...base, location: location ?? null } : base;
}

export const dimoProvider: TelemetryProvider = {
  name: "dimo",
  async fetchTelemetry(options: FetchTelemetryOptions): Promise<VehicleTelemetryPayload> {
    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const fetchImpl = options.fetchImpl ?? fetch;

    const tokenId = Number.parseInt(options.externalId.trim(), 10);
    if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
      return { status: "unavailable", provider: "dimo", message: UNAVAILABLE_MESSAGE };
    }

    const creds = readDimoCreds(options.env);
    if (!creds) {
      return { status: "unavailable", provider: "dimo", message: UNAVAILABLE_MESSAGE };
    }

    const scopeKey = options.includeLocation ? "admin" : "owner";
    const cacheKey = `${tokenId}:${scopeKey}`;
    const cached = telemetryCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.payload;
    }

    const privileges = options.includeLocation ? DIMO_ADMIN_PRIVILEGES : DIMO_OWNER_PRIVILEGES;
    const query = buildTelemetryQuery(options.includeLocation);

    const runQuery = async (forceRefresh: boolean): Promise<Record<string, unknown>> => {
      const vjwt = await getVehicleJwt(creds, tokenId, privileges, nowMs, fetchImpl, forceRefresh);
      const gql = (await fetchJsonWithTimeout(fetchImpl, TELEMETRY_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${vjwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables: { tokenId } }),
      })) as { data?: { signalsLatest?: Record<string, unknown> | null }; errors?: unknown[] };

      if (Array.isArray(gql?.errors) && gql.errors.length > 0 && !gql?.data?.signalsLatest) {
        throw new Error("dimo_graphql_error");
      }
      if (!gql?.data?.signalsLatest || typeof gql.data.signalsLatest !== "object") {
        throw new Error("dimo_no_signals");
      }
      return gql.data.signalsLatest;
    };

    try {
      let latest: Record<string, unknown>;
      try {
        latest = await runQuery(false);
      } catch (err) {
        if (err instanceof DimoHttpError && err.status === 401) {
          vehicleJwtCache.delete(`${creds.clientId}:${tokenId}:${privileges.join(",")}`);
          devJwtCache.delete(`${creds.clientId}|${creds.redirectUri}`);
          latest = await runQuery(true);
        } else {
          throw err;
        }
      }

      const payload = normalizeSignalsLatest(latest, options.includeLocation, now);
      telemetryCache.set(cacheKey, { payload, expiresAtMs: nowMs + TELEMETRY_CACHE_TTL_MS });
      return payload;
    } catch {
      return { status: "unavailable", provider: "dimo", message: UNAVAILABLE_MESSAGE };
    }
  },
};

/** Expiry of the configured DIMO client's own grants. Never returns grantee addresses or tokens. */
export async function fetchDimoGrantExpiry(options: {
  externalId: string;
  env: PortalEnv;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const creds = readDimoCreds(options.env);
  const rawId = options.externalId.trim();
  const tokenId = Number(rawId);
  if (!creds || !/^\d+$/.test(rawId) || !Number.isSafeInteger(tokenId) || tokenId <= 0) return null;
  try {
    const result = (await fetchJsonWithTimeout(options.fetchImpl ?? fetch, "https://identity-api.dimo.zone/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "query Grants($tokenId: Int!) { vehicle(tokenId: $tokenId) { privileges(first: 50) { nodes { id user expiresAt } } sacds(first: 50) { nodes { grantee expiresAt } } } }",
        variables: { tokenId },
      }),
    })) as {
      data?: {
        vehicle?: {
          privileges?: { nodes?: { id?: unknown; user?: unknown; expiresAt?: unknown }[] };
          sacds?: { nodes?: { grantee?: unknown; expiresAt?: unknown }[] };
        } | null;
      };
    };
    const vehicle = result?.data?.vehicle;
    const client = creds.clientId.toLowerCase();
    const expiries: number[] = [];
    const add = (value: unknown) => {
      const time = monitoringTime(value);
      if (time) expiries.push(Date.parse(time));
    };
    for (const grant of vehicle?.sacds?.nodes ?? []) {
      if (!grant || typeof grant.grantee !== "string" || grant.grantee.toLowerCase() !== client) continue;
      add(grant.expiresAt);
    }
    for (const grant of vehicle?.privileges?.nodes ?? []) {
      if (!grant || typeof grant.user !== "string" || grant.user.toLowerCase() !== client) continue;
      if (Number(grant.id) === 1) add(grant.expiresAt);
    }
    return expiries.length > 0 ? new Date(Math.max(...expiries)).toISOString() : null;
  } catch {
    return null;
  }
}

export function monitoringTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
