"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { OwnerMaintenanceApprovals } from "@/components/portal/owner-maintenance-approvals";
import { OwnerPortalPage, type OwnerQuery } from "@/components/portal/owner-portal-page";
import type { OwnerOverviewJson } from "@/lib/portal/owner-analytics-json";
import type { OwnerYourCostsJson } from "@/lib/portal/owner-costs-store";

import { OwnerOverviewView } from "./overview-view";

function endpoint(query: OwnerQuery): string {
  return `/api/portal/fleet/overview${query.month ? `?month=${query.month}` : ""}`;
}

/**
 * The Overview plus the owner's own "Your costs" for the same month. The costs come from their own endpoint, so a
 * failure or a missing My costs table only hides those two tiles; the Overview itself is untouched.
 */
function OverviewWithCosts({ data }: { data: OwnerOverviewJson }) {
  const [loaded, setLoaded] = useState<{ month: string; costs: OwnerYourCostsJson | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<OwnerYourCostsJson | { available: false }>("/api/portal/fleet/my-costs?month=" + data.month);
      if (cancelled) return;
      setLoaded({ month: data.month, costs: result.ok && result.data && result.data.available ? result.data : null });
    })();
    return () => {
      cancelled = true;
    };
  }, [data.month]);
  const costs = loaded && loaded.month === data.month ? loaded.costs : null;
  return (
    <>
      <OwnerMaintenanceApprovals compact />
      <OwnerOverviewView data={data} yourCosts={costs} />
    </>
  );
}

export function OwnerOverview() {
  return (
    <OwnerPortalPage<OwnerOverviewJson>
      section="overview"
      title="Overview"
      endpoint={endpoint}
      render={(data) => <OverviewWithCosts data={data} />}
    />
  );
}
