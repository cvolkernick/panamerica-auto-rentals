import type { PortalD1 } from "../d1";
import type { PortalEnv } from "../env";
import { dimoProvider } from "./dimo";
import { getEnabledCarIntegration } from "./store";
import {
  NOT_AVAILABLE_MESSAGE,
  UNAVAILABLE_MESSAGE,
  type TelemetryProvider,
  type VehicleTelemetryPayload,
} from "./types";

export * from "./types";
export { clearDimoCaches, DIMO_ADMIN_PRIVILEGES, DIMO_OWNER_PRIVILEGES } from "./dimo";
export { createCarIntegration, DEFAULT_OWNER_LOCATION, getEnabledCarIntegration, listCarIntegrations } from "./store";

const PROVIDERS: Record<string, TelemetryProvider> = {
  dimo: dimoProvider,
};

export async function getVehicleTelemetry(
  db: PortalD1,
  env: PortalEnv,
  carId: number,
  options: {
    role: "admin" | "owner";
    now?: Date;
    fetchImpl?: typeof fetch;
  }
): Promise<VehicleTelemetryPayload> {
  const integration = await getEnabledCarIntegration(db, carId);
  if (!integration) {
    return { status: "not_available", message: NOT_AVAILABLE_MESSAGE };
  }

  const provider = PROVIDERS[integration.provider.toLowerCase()];
  if (!provider) {
    return { status: "unavailable", provider: integration.provider, message: UNAVAILABLE_MESSAGE };
  }

  // The owner route checks that the requester is the current owner before calling this.
  const includeLocation =
    options.role === "admin" || (options.role === "owner" && Number(integration.owner_location) === 1);
  const result = await provider.fetchTelemetry({
    externalId: integration.external_id,
    includeLocation,
    env,
    now: options.now,
    fetchImpl: options.fetchImpl,
  });

  if (options.role !== "admin" && !includeLocation && result.status === "ok" && "location" in result) {
    const copy = { ...result };
    delete copy.location;
    return copy;
  }

  return result;
}
