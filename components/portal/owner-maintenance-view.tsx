"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { Panel } from "@/components/portal/owner-ui";
import type { MaintenancePageJson } from "@/lib/portal/car-maintenance-page-shared";

function money(cents: number | null): string {
  if (cents === null) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

/** Read-only maintenance for the signed-in owner. Writes stay on the admin car page. */
export function OwnerMaintenanceView({ carId }: { carId: number }) {
  const [page, setPage] = useState<MaintenancePageJson | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<MaintenancePageJson>(`/api/portal/cars/${carId}/maintenance-page`);
      if (cancelled) return;
      if (!result.ok || !result.data) {
        setError(true);
        return;
      }
      setPage(result.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [carId]);

  if (error) {
    return (
      <Panel id="maintenance" title="Maintenance" subtitle="Read-only" className="mt-6">
        <p className="mt-4 text-sm text-white/60">Could not load maintenance for this car.</p>
      </Panel>
    );
  }
  if (!page) {
    return (
      <Panel id="maintenance" title="Maintenance" subtitle="Read-only" className="mt-6">
        <p className="mt-4 text-sm text-white/60">Loading maintenance.</p>
      </Panel>
    );
  }

  return (
    <div data-owner-maintenance>
    <Panel id="maintenance" title="Maintenance" subtitle="Read-only service history, intervals, and downtime" className="mt-6">
      {page.history.length === 0 ? (
        <p className="mt-4 text-sm text-white/60">No maintenance rows yet.</p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[36rem] text-left text-sm">
            <thead className="text-xs text-white/50">
              <tr>
                <th className="py-2 pr-3 font-normal">Date</th>
                <th className="px-3 py-2 font-normal">Type</th>
                <th className="px-3 py-2 font-normal">Mileage</th>
                <th className="px-3 py-2 font-normal">Cost</th>
                <th className="py-2 pl-3 font-normal">Notes</th>
              </tr>
            </thead>
            <tbody>
              {page.history.map((row) => (
                <tr key={row.key} className="border-t border-white/5 text-white/85">
                  <td className="py-2.5 pr-3 whitespace-nowrap">{row.date}</td>
                  <td className="px-3 py-2.5">{row.typeLabel}</td>
                  <td className="px-3 py-2.5">{row.mileage === null ? "—" : row.mileage.toLocaleString("en-US")}</td>
                  <td className="px-3 py-2.5">{money(row.costCents)}</td>
                  <td className="py-2.5 pl-3">{row.notes ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ul className="mt-6 grid gap-2 text-sm text-white/80">
        {page.intervals.map((interval) => (
          <li key={interval.kind}>
            {interval.label}: next due {interval.nextDueDate ?? "—"}
            {interval.nextDueMiles !== null ? " · " + interval.nextDueMiles.toLocaleString("en-US") + " mi" : ""}
            {interval.status === "overdue" || interval.status === "upcoming" ? " · " + interval.status : ""}
          </li>
        ))}
      </ul>
      {page.blocks.length > 0 ? (
        <ul className="mt-4 text-sm text-white/70">
          {page.blocks.map((block) => (
            <li key={block.id}>
              Downtime {block.startDate} – {block.endDate}
              {block.reason ? " · " + block.reason : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
    </div>
  );
}
