"use client";

import { OwnerPortalPage, type OwnerQuery } from "@/components/portal/owner-portal-page";
import type { OwnerUtilizationJson } from "@/lib/portal/owner-analytics-json";

import { OwnerUtilizationView } from "./utilization-view";

function endpoint(query: OwnerQuery): string {
  return `/api/portal/fleet/utilization${query.month ? `?month=${query.month}` : ""}`;
}

export function OwnerUtilization() {
  return (
    <OwnerPortalPage<OwnerUtilizationJson>
      section="utilization"
      title="Utilization"
      crumbs={() => ["Utilization"]}
      endpoint={endpoint}
      render={(data) => <OwnerUtilizationView data={data} />}
    />
  );
}
