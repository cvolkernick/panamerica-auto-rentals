import type { PortalD1 } from "../d1";
import { isMissingSchema } from "../receipts";
import type { CarIntegrationRow } from "./types";

const INTEGRATION_COLUMNS =
  "id, car_id, provider, external_id, enabled, owner_location, settings_json, created_at, updated_at";

export async function getEnabledCarIntegration(
  db: PortalD1,
  carId: number,
  provider?: string
): Promise<CarIntegrationRow | null> {
  try {
    if (provider) {
      return await db
        .prepare(
          `SELECT ${INTEGRATION_COLUMNS} FROM car_integrations
           WHERE car_id = ? AND provider = ? AND enabled = 1
           ORDER BY id ASC LIMIT 1`
        )
        .bind(carId, provider)
        .first<CarIntegrationRow>();
    }
    return await db
      .prepare(
        `SELECT ${INTEGRATION_COLUMNS} FROM car_integrations
         WHERE car_id = ? AND enabled = 1
         ORDER BY id ASC LIMIT 1`
      )
      .bind(carId)
      .first<CarIntegrationRow>();
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}

export async function listCarIntegrations(db: PortalD1, carId: number): Promise<CarIntegrationRow[]> {
  try {
    const res = await db
      .prepare(
        `SELECT ${INTEGRATION_COLUMNS} FROM car_integrations
         WHERE car_id = ? ORDER BY id ASC`
      )
      .bind(carId)
      .all<CarIntegrationRow>();
    return res.results;
  } catch (error) {
    if (isMissingSchema(error)) return [];
    throw error;
  }
}

/** Owners see the vehicle location by default. The per-car flag can still turn it off. */
export const DEFAULT_OWNER_LOCATION = 1;

/**
 * Create an integration through the application. Always writes owner_location explicitly:
 * the original 0051 column default is 0, so manual SQL inserts must also specify this column.
 */
export async function createCarIntegration(
  db: PortalD1,
  input: {
    carId: number;
    provider: string;
    externalId: string;
    enabled?: boolean;
    ownerLocation?: boolean;
    settingsJson?: string | null;
  }
): Promise<void> {
  const ownerLocation = input.ownerLocation === undefined
    ? DEFAULT_OWNER_LOCATION
    : input.ownerLocation ? 1 : 0;
  await db
    .prepare(
      `INSERT INTO car_integrations (car_id, provider, external_id, enabled, owner_location, settings_json)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(input.carId, input.provider, input.externalId, input.enabled ? 1 : 0, ownerLocation, input.settingsJson ?? null)
    .run();
}
