"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { MaintenanceRow } from "@/components/portal/maintenance/maintenance-row";
import { MaintenanceSummary } from "@/components/portal/maintenance/maintenance-summary";
import { maintenanceListQuery } from "@/lib/portal/maintenance-display";
import type { MaintenanceItemJson, MaintenanceListJson } from "@/lib/portal/types";

export function MaintenanceManagerSummaryView({
  summary,
  items,
  assignedToMe,
  onAssignedToMe,
}: {
  summary: MaintenanceListJson["summary"];
  items: MaintenanceItemJson[];
  assignedToMe: boolean;
  onAssignedToMe: (value: boolean) => void;
}) {
  return (
    <section className="mt-10 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" aria-labelledby="manager-maintenance-title" data-manager-maintenance>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="manager-maintenance-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
          Maintenance
        </h2>
        <label className="flex items-center gap-2 text-sm text-white/80" data-assigned-to-me>
          <input type="checkbox" checked={assignedToMe} onChange={(event) => onAssignedToMe(event.target.checked)} />
          Assigned to me
        </label>
      </div>
      <div className="mt-4">
        <MaintenanceSummary summary={summary} />
      </div>
      <div className="mt-6 grid gap-3" data-manager-maintenance-queue>
        {items.length === 0 ? <p className="text-sm text-white/70">No open maintenance items.</p> : null}
        {items.map((item) => (
          <div key={item.id}>
            <p className="mb-1 text-sm text-white/60">{item.carLabel}</p>
            <MaintenanceRow item={item} actor="manager" selected={false} onSelect={() => undefined} onStatus={() => undefined} />
          </div>
        ))}
      </div>
    </section>
  );
}

export function MaintenanceManagerSummary() {
  const [assignedToMe, setAssignedToMe] = useState(false);
  const [list, setList] = useState<MaintenanceListJson | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const query = maintenanceListQuery({ status: "open", assignedToMe });
      const result = await portalRequest<MaintenanceListJson>(`/api/portal/manager/maintenance${query}`);
      if (cancelled) return;
      if (!result.ok || !result.data) {
        setError("Could not load maintenance.");
        return;
      }
      setError("");
      setList(result.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [assignedToMe]);

  if (error) return <p className="mt-10 text-base text-white/70">{error}</p>;
  if (!list) return <p className="mt-10 text-base text-white/70">Loading maintenance.</p>;
  return (
    <MaintenanceManagerSummaryView summary={list.summary} items={list.items} assignedToMe={assignedToMe} onAssignedToMe={setAssignedToMe} />
  );
}
