import type { PortalD1 } from "../d1";
import type { PortalEnv } from "../env";
import { json } from "../http";
import { dimoProvider, fetchDimoGrantExpiry, monitoringTime } from "./dimo";
import { getEnabledCarIntegration } from "./store";

export const TEAM_TELEMETRY_REST = /^\/cars\/([^/]*)\/telemetry$/;
const CODES_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function notEnabled(): Response {
  return json({ error: "integration_not_enabled", message: "This car has no enabled vehicle integration." }, 404);
}

/** Only called after handleTeam authenticates the full team token. */
export async function routeTeamTelemetry(
  db: PortalD1,
  env: PortalEnv,
  rawId: string,
  method: string
): Promise<Response> {
  if (method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
  const carId = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(carId)) return json({ error: "not_found" }, 404);

  const car = await db.prepare("SELECT id FROM cars WHERE id = ?").bind(carId).first<{ id: number }>();
  if (!car) return json({ error: "not_found" }, 404);
  const integration = await getEnabledCarIntegration(db, carId);
  if (!integration || Number(integration.enabled) !== 1) return notEnabled();
  if (integration.provider.toLowerCase() !== "dimo") {
    return json({ error: "telemetry_unavailable" }, 503);
  }

  const now = new Date();
  const [telemetry, grantExpiresAt] = await Promise.all([
    dimoProvider.fetchTelemetry({
      externalId: integration.external_id,
      includeLocation: false,
      env,
      now,
    }),
    fetchDimoGrantExpiry({ externalId: integration.external_id, env }),
  ]);

  const current = await getEnabledCarIntegration(db, carId);
  if (!current || Number(current.enabled) !== 1) return notEnabled();
  if (
    current.id !== integration.id ||
    current.provider !== integration.provider ||
    current.external_id !== integration.external_id
  ) {
    return json({ error: "telemetry_unavailable" }, 503);
  }

  if (telemetry.status !== "ok") {
    return json({ error: "telemetry_unavailable", grantExpiresAt: monitoringTime(grantExpiresAt) }, 503);
  }

  const stored = telemetry.signals.storedCodes;
  const reportedAt = stored ? monitoringTime(stored.reportedAt) : null;
  const codes =
    stored && reportedAt && now.getTime() - Date.parse(reportedAt) <= CODES_WINDOW_MS
      ? stored.codes
          .filter((code) => typeof code === "string" && /^[PCBU][0-9A-F]{4}$/i.test(code))
          .map((code) => ({ code, reportedAt }))
      : [];

  return json({
    lastSignalAt: monitoringTime(telemetry.lastSeen?.timestamp),
    grantExpiresAt: monitoringTime(grantExpiresAt),
    codes,
  });
}
