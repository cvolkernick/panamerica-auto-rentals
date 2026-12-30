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
