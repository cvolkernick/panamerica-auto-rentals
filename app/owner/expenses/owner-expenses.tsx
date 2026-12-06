"use client";

import { OwnerPortalPage, type OwnerQuery } from "@/components/portal/owner-portal-page";
import type { OwnerExpensesJson } from "@/lib/portal/owner-analytics-json";

import { OwnerExpensesView } from "./expenses-view";

function endpoint(query: OwnerQuery): string {
  return `/api/portal/fleet/expenses${query.month ? `?month=${query.month}` : ""}`;
}

export function OwnerExpenses() {
  return (
    <OwnerPortalPage<OwnerExpensesJson>
      section="expenses"
      title="Expenses"
      crumbs={() => ["Expenses"]}
      endpoint={endpoint}
      render={(data) => <OwnerExpensesView data={data} />}
    />
  );
}
