"use client";

import { OwnerPortalPage, type OwnerQuery } from "@/components/portal/owner-portal-page";
import type { OwnerOverviewJson } from "@/lib/portal/owner-analytics-json";

import { OwnerOverviewView } from "./overview-view";

function endpoint(query: OwnerQuery): string {
  return `/api/portal/fleet/overview${query.month ? `?month=${query.month}` : ""}`;
}

export function OwnerOverview() {
  return (
    <OwnerPortalPage<OwnerOverviewJson>
      section="overview"
      title="Overview"
      endpoint={endpoint}
      render={(data) => <OwnerOverviewView data={data} />}
    />
  );
}
