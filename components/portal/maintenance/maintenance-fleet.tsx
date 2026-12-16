"use client";

import { useEffect, useState, type ReactNode } from "react";

import { portalRequest } from "@/components/portal/api";
import { MaintenanceDetail } from "@/components/portal/maintenance/maintenance-detail";
import { MaintenanceRow } from "@/components/portal/maintenance/maintenance-row";
import { MaintenanceSummary } from "@/components/portal/maintenance/maintenance-summary";
import { portalInputClass } from "@/components/portal/ui";
import {
  MAINTENANCE_PRIORITIES,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  carHrefFromLabel,
  doNotRentCars,
  maintenanceListQuery,
  type MaintenanceListFilters,
} from "@/lib/portal/maintenance-display";
import { MAINTENANCE_IMPACTS, MAINTENANCE_STATUSES } from "@/lib/portal/maintenance";
import type { MaintenanceDetailJson, MaintenanceItemJson, MaintenanceListJson } from "@/lib/portal/types";

const selectClass = `${portalInputClass} w-full`;

export function MaintenanceFleetView({
  summary,
  blockItems,
  items,
  filters,
  detail,
  today,
  onFilters,
  onSelect,
  onChanged,
}: {
  summary: MaintenanceListJson["summary"];
  blockItems: MaintenanceItemJson[];
  items: MaintenanceItemJson[];
  filters: MaintenanceListFilters;
  detail: MaintenanceDetailJson | null;
  today: string;
  onFilters: (filters: MaintenanceListFilters) => void;
  onSelect: (id: number) => void;
  onChanged: () => void;
}) {
  const blocked = doNotRentCars(blockItems);
  return (
    <div className="mt-8 grid gap-8" data-maintenance-fleet>
      <MaintenanceSummary summary={summary} />
      <section aria-labelledby="do-not-rent-title" data-do-not-rent-block>
        <h2 id="do-not-rent-title" className="text-xl font-bold text-white">
          Do not rent
        </h2>
        {blocked.length === 0 ? (
          <p className="mt-3 text-sm text-white/70">No cars are marked do not rent.</p>
        ) : (
          <ul className="mt-3 grid gap-2">
            {blocked.map((car) => (
              <li key={car.carId}>
                <a href={car.href} className="text-gold hover:underline">
                  {car.carLabel}
                </a>
                <span className="ml-2 rounded-full bg-red/30 px-2 py-1 text-xs text-white" data-do-not-rent>
                  Do not rent
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-maintenance-filters>
        <Filter label="Status" value={filters.status ?? "open"} onChange={(status) => onFilters({ ...filters, status })}>
          <option value="open">Open</option>
          <option value="all">All</option>
          {MAINTENANCE_STATUSES.map((status) => (
            <option key={status} value={status}>
              {status}
            </option>
          ))}
        </Filter>
        <Filter label="Priority" value={filters.priority ?? ""} onChange={(priority) => onFilters({ ...filters, priority })}>
          <option value="">Any</option>
          {MAINTENANCE_PRIORITIES.map((priority) => (
            <option key={priority} value={priority}>
              {priority}
            </option>
          ))}
        </Filter>
        <Filter label="Impact" value={filters.rentalImpact ?? ""} onChange={(rentalImpact) => onFilters({ ...filters, rentalImpact })}>
          <option value="">Any</option>
          {MAINTENANCE_IMPACTS.map((impact) => (
            <option key={impact} value={impact}>
              {impact}
            </option>
          ))}
        </Filter>
        <label className="flex items-end gap-2 pb-2 text-sm text-white/80">
          <input type="checkbox" checked={Boolean(filters.overdue)} onChange={(event) => onFilters({ ...filters, overdue: event.target.checked })} />
          Overdue
        </label>
        <label className="flex items-end gap-2 pb-2 text-sm text-white/80" data-needs-record-filter>
          <input
            type="checkbox"
            checked={Boolean(filters.needsRecord)}
            onChange={(event) => onFilters({ ...filters, needsRecord: event.target.checked })}
          />
          Needs record
        </label>
        <label className="grid gap-1 text-sm text-white/70">
          Car id
          <input className={selectClass} value={filters.carId ?? ""} onChange={(event) => onFilters({ ...filters, carId: event.target.value })} />
        </label>
        <label className="grid gap-1 text-sm text-white/70">
          Manager id
          <input className={selectClass} value={filters.managerId ?? ""} onChange={(event) => onFilters({ ...filters, managerId: event.target.value })} />
        </label>
        <label className="grid gap-1 text-sm text-white/70">
          Assignee id
          <input
            className={selectClass}
            value={filters.assignedManagerId ?? ""}
            onChange={(event) => onFilters({ ...filters, assignedManagerId: event.target.value })}
          />
        </label>
      </form>
      <div className="grid gap-3" data-maintenance-results>
        {items.length === 0 ? <p className="text-sm text-white/70">No matching items.</p> : null}
        {items.map((item) => (
          <div key={item.id}>
            <a className="text-sm text-gold hover:underline" href={carHrefFromLabel(item.carId, item.carLabel)}>
              {item.carLabel}
            </a>
            <MaintenanceRow item={item} actor="admin" selected={detail?.item.id === item.id} onSelect={() => onSelect(item.id)} onStatus={() => undefined} />
          </div>
        ))}
      </div>
      {detail ? (
        <MaintenanceDetail
          detail={detail}
          today={today}
          canRecordExpense={MAINTENANCE_RECORD_EXPENSE_ENABLED}
          canReopen
          apiBase="/api/portal/admin"
          actor="admin"
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}

function Filter({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-sm text-white/70">
      {label}
      <select className={selectClass} value={value} onChange={(event) => onChange(event.target.value)}>
        {children}
      </select>
    </label>
  );
}

export function MaintenanceFleet({ today }: { today: string }) {
  const [filters, setFilters] = useState<MaintenanceListFilters>({ status: "open" });
  const [blockItems, setBlockItems] = useState<MaintenanceItemJson[]>([]);
  const [list, setList] = useState<MaintenanceListJson | null>(null);
  const [detail, setDetail] = useState<MaintenanceDetailJson | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const query = maintenanceListQuery({ ...filters, status: filters.status || "open" });
      const [open, filtered] = await Promise.all([
        portalRequest<MaintenanceListJson>("/api/portal/admin/maintenance?status=open"),
        portalRequest<MaintenanceListJson>(`/api/portal/admin/maintenance${query}`),
      ]);
      if (cancelled) return;
      if (!open.ok || !open.data || !filtered.ok || !filtered.data) {
        setError(
          open.error?.reason === "migration_pending"
            ? "Maintenance is not available yet. The database update has not been applied."
            : "Could not load maintenance."
        );
        return;
      }
      setError("");
      setBlockItems(open.data.items);
      setList(filtered.data);
      if (selectedId !== null) {
        const loaded = await portalRequest<MaintenanceDetailJson>(`/api/portal/admin/maintenance/${selectedId}`);
        if (!cancelled && loaded.ok && loaded.data) setDetail(loaded.data);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [filters, reload, selectedId]);

  if (error) return <p className="mt-6 text-base text-white/70">{error}</p>;
  if (!list) return <p className="mt-6 text-base text-white/70">Loading maintenance.</p>;
  return (
    <MaintenanceFleetView
      summary={list.summary}
      blockItems={blockItems}
      items={list.items}
      filters={filters}
      detail={detail}
      today={today}
      onFilters={setFilters}
      onSelect={setSelectedId}
      onChanged={() => setReload((value) => value + 1)}
    />
  );
}
