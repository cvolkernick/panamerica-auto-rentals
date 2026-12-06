"use client";

import { OwnerPortalPage, type OwnerQuery } from "@/components/portal/owner-portal-page";
import type { OwnerOverviewJson, OwnerVehicleDetailJson } from "@/lib/portal/owner-analytics-json";

import { OwnerVehicleView, VehicleNotFound, VehiclePicker } from "./vehicle-view";

type VehiclePageData = OwnerVehicleDetailJson | OwnerOverviewJson;

/** ?car=<id> shows that car (404 from the API for any car that is not the owner's); no car lists them. */
function endpoint(query: OwnerQuery): string {
  const month = query.month ? `?month=${query.month}` : "";
  return query.car ? `/api/portal/cars/${query.car}/detail${month}` : `/api/portal/fleet/overview${month}`;
}

function isDetail(data: VehiclePageData): data is OwnerVehicleDetailJson {
  return "car" in data;
}

export function OwnerVehicle() {
  return (
    <OwnerPortalPage<VehiclePageData>
      section="vehicles"
      title="Vehicle detail"
      crumbs={(data) => (data && isDetail(data) ? ["Vehicles", `${data.car.make} ${data.car.model}`] : ["Vehicles"])}
      endpoint={endpoint}
      notFound={<VehicleNotFound />}
      render={(data) => (isDetail(data) ? <OwnerVehicleView data={data} /> : <VehiclePicker data={data} />)}
    />
  );
}
