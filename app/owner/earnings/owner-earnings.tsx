"use client";

import { OwnerPortalPage, type OwnerQuery } from "@/components/portal/owner-portal-page";
import type { OwnerEarningsJson } from "@/lib/portal/owner-analytics-json";

import { OwnerEarningsView } from "./earnings-view";

function endpoint(query: OwnerQuery): string {
  return `/api/portal/fleet/earnings${query.month ? `?month=${query.month}` : ""}`;
}

export function OwnerEarnings() {
  return (
    <OwnerPortalPage<OwnerEarningsJson>
      section="earnings"
      title="Earnings"
      crumbs={() => ["Earnings"]}
      endpoint={endpoint}
      render={(data) => <OwnerEarningsView data={data} />}
    />
  );
}
