/**
 * Owner analytics routes. Every response goes through an explicit allowlist serializer
 * (owner-analytics-json.ts).
 *
 *   GET /api/portal/fleet/overview|earnings|expenses|utilization?month=YYYY-MM
 *   GET /api/portal/cars/:id/detail?month=YYYY-MM
 *
 * Identity is the session owner id passed in by the handler. The only client inputs are the
 * validated month and, for the detail route, a car id that is looked up inside the owner's own
 * loaded cars: an id that is missing, malformed, or another owner's answers the same 404.
 * GET only; every other method is 404, like the other owner routes.
 */
import { withCarIdInsurance, type CarInsurance } from "./car-insurance";
import type { PortalD1 } from "./d1";
import { json, validationError } from "./http";
import { currentMonthEastern, todayEastern } from "./ledger";
import {
  buildEarnings,
  buildExpenses,
  buildOverview,
  buildOwnerContext,
  buildUtilization,
  buildVehicleDetail,
} from "./owner-analytics";
import { earningsJson, expensesJson, overviewJson, utilizationJson, vehicleDetailJson } from "./owner-analytics-json";
import { loadOwnerData, OwnerScopeViolation } from "./owner-analytics-store";
import { parseLedgerMonth } from "./validate";

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

export type OwnerAnalyticsDeps = {
  today?: string;
  promoFirstMonth?: string | null;
  /** 0046 rolling promo start date from the signed-in owner row (avoids an extra query). */
  promoStartDate?: string | null;
};

export async function routeOwnerAnalytics(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  ownerId: number,
  deps: OwnerAnalyticsDeps = {}
): Promise<Response | null> {
  const fleet = path.match(/^\/api\/portal\/fleet\/(overview|earnings|expenses|utilization)$/);
  const detail = path.match(/^\/api\/portal\/cars\/([^/]+)\/detail$/);
  if (!fleet && !detail) return null;
  if (method !== "GET") return notFound();

  const today = deps.today ?? todayEastern();
  const parsed = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
  if (!parsed.ok) return validationError(parsed.fields);
  const month = parsed.value ?? (deps.today ? deps.today.slice(0, 7) : currentMonthEastern());

  let carId: number | null = null;
  if (detail) {
    carId = parsePathId(detail[1]);
    if (carId === null) return notFound();
  }

  try {
    const data = await loadOwnerData(
      db,
      ownerId,
      deps.promoStartDate !== undefined
        ? { promoFirstMonth: deps.promoFirstMonth ?? null, promoStartDate: deps.promoStartDate }
        : deps.promoFirstMonth
    );
    const owner = buildOwnerContext(data, month, today);
    if (detail) {
      const view = buildVehicleDetail(owner, carId as number);
      if (!view) return notFound();
      const detailJson = vehicleDetailJson(view);
      const [car] = await withCarIdInsurance(db, [detailJson.car]);
      return json({ ...detailJson, car } satisfies typeof detailJson & { car: CarInsurance });
    }
    switch (fleet?.[1]) {
      case "overview": {
        const body = overviewJson(buildOverview(owner));
        return json({ ...body, vehicles: await withCarIdInsurance(db, body.vehicles) } satisfies typeof body & { vehicles: CarInsurance[] });
      }
      case "earnings": {
        const body = earningsJson(buildEarnings(owner));
        return json({ ...body, vehicles: await withCarIdInsurance(db, body.vehicles) } satisfies typeof body & { vehicles: CarInsurance[] });
      }
      case "expenses":
        return json(expensesJson(buildExpenses(owner)));
      default: {
        const body = utilizationJson(buildUtilization(owner));
        return json({ ...body, vehicles: await withCarIdInsurance(db, body.vehicles) } satisfies typeof body & { vehicles: CarInsurance[] });
      }
    }
  } catch (error) {
    if (error instanceof OwnerScopeViolation) {
      console.error("owner_scope_violation");
      return json({ error: "server_error" }, 500);
    }
    throw error;
  }
}
