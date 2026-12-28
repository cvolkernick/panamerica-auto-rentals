"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { portalRequest } from "@/components/portal/api";
import { MaintenanceDetail } from "@/components/portal/maintenance/maintenance-detail";
import { MaintenanceRow } from "@/components/portal/maintenance/maintenance-row";
import type { MaintenanceStatus } from "@/lib/portal/maintenance-display";
import { MaintenanceSummary } from "@/components/portal/maintenance/maintenance-summary";
import { portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import {
  MAINTENANCE_PRIORITIES,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  OWNER_APPROVAL_LABELS,
  carHrefFromLabel,
  doNotRentCars,
  formatThresholdDollars,
  maintenanceListQuery,
  parseThresholdDollarsInput,
  type MaintenanceListFilters,
} from "@/lib/portal/maintenance-display";
import { MAINTENANCE_IMPACTS, MAINTENANCE_STATUSES } from "@/lib/portal/maintenance";
import {
  MAINTENANCE_LINK_UNAVAILABLE,
  hasMaintenanceItemParam,
  maintenanceItemIdFromSearch,
} from "@/lib/portal/maintenance-link";
import type {
  MaintenanceApprovalSettingsJson,
  MaintenanceDetailJson,
  MaintenanceItemJson,
  MaintenanceListJson,
  OwnerApprovalStatus,
} from "@/lib/portal/types";

const selectClass = `${portalInputClass} w-full`;

export function MaintenanceFleetView({
  summary,
  blockItems,
  items,
  filters,
  detail,
  today,
  thresholdCents = null,
  thresholdSaving = false,
  thresholdMessage = "",
  thresholdError = "",
  paymentBusyId = null,
  linkNotice = "",
  highlightDetail = false,
  onSaveThreshold,
  onMarkPaidReady,
  onFilters,
  onSelect,
  onChanged,
  onStatus,
}: {
  summary: MaintenanceListJson["summary"];
  blockItems: MaintenanceItemJson[];
  items: MaintenanceItemJson[];
  filters: MaintenanceListFilters;
  detail: MaintenanceDetailJson | null;
  today: string;
  thresholdCents?: number | null;
  thresholdSaving?: boolean;
  thresholdMessage?: string;
  thresholdError?: string;
  paymentBusyId?: number | null;
  /** Uniform non-leaking message when a shared ?item= link cannot be opened. */
  linkNotice?: string;
  highlightDetail?: boolean;
  onSaveThreshold?: (cents: number) => void;
  onMarkPaidReady?: (itemId: number) => void;
  onFilters: (filters: MaintenanceListFilters) => void;
  onSelect: (id: number) => void;
  onChanged: () => void;
  onStatus?: (item: MaintenanceItemJson, status: MaintenanceStatus, odometerMi?: number) => void;
}) {
  const [thresholdInput, setThresholdInput] = useState(
    thresholdCents !== null ? formatThresholdDollars(thresholdCents) : ""
  );
  const [seenThreshold, setSeenThreshold] = useState(thresholdCents);
  const [localThresholdError, setLocalThresholdError] = useState("");
  if (seenThreshold !== thresholdCents) {
    setSeenThreshold(thresholdCents);
    if (thresholdCents !== null) setThresholdInput(formatThresholdDollars(thresholdCents));
  }

  const blocked = doNotRentCars(blockItems);
  const pendingPayment = blockItems.filter((item) => item.ownerApprovalStatus === "pending_admin_payment");

  return (
    <div className="mt-8 grid gap-8" data-maintenance-fleet>
      {linkNotice ? (
        <p role="alert" className="rounded-lg bg-white/5 px-4 py-3 text-base text-white/80 ring-1 ring-white/10" data-maintenance-link-unavailable>
          {linkNotice}
        </p>
      ) : null}
      <MaintenanceSummary summary={summary} />
      {thresholdCents !== null && onSaveThreshold ? (
        <section
          aria-labelledby="owner-approval-threshold-title"
          data-owner-approval-threshold
          className="rounded-xl bg-navy-mid p-5 ring-1 ring-white/10"
        >
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="font-heading text-[0.65rem] tracking-[0.2em] text-gold uppercase">
                Owner approval rule
              </p>
              <h2 id="owner-approval-threshold-title" className="mt-1 text-lg font-bold text-white">
                Owner approval threshold
              </h2>
              <p className="mt-1 text-sm text-white/65">
                Maintenance estimates strictly above this amount require owner approval before service.
              </p>
            </div>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const parsed = parseThresholdDollarsInput(thresholdInput);
                if (!parsed.ok) {
                  setLocalThresholdError(parsed.error);
                  return;
                }
                setLocalThresholdError("");
                onSaveThreshold(parsed.cents);
              }}
            >
              <label className="grid gap-1 text-xs text-white/70">
                Threshold (USD)
                <input
                  className={`${portalInputClass} w-36`}
                  inputMode="decimal"
                  data-threshold-input
                  value={thresholdInput}
                  onChange={(event) => {
                    setThresholdInput(event.target.value);
                    if (localThresholdError) setLocalThresholdError("");
                  }}
                />
              </label>
              <Button
                type="submit"
                disabled={thresholdSaving}
                data-threshold-save
                className="h-11 bg-gold px-4 font-heading text-xs font-bold tracking-[0.16em] text-navy uppercase hover:bg-gold/90"
              >
                {thresholdSaving ? "Saving…" : "Save threshold"}
              </Button>
            </form>
          </div>
          {localThresholdError || thresholdError ? (
            <p role="alert" className="mt-2 text-xs text-red-300">
              {localThresholdError || thresholdError}
            </p>
          ) : null}
          {thresholdMessage ? (
            <p role="status" className="mt-2 text-xs text-emerald-200">
              {thresholdMessage}
            </p>
          ) : null}
        </section>
      ) : null}
      {pendingPayment.length > 0 ? (
        <section
          aria-labelledby="pending-admin-payment-title"
          data-pending-admin-payment-queue
          className="rounded-xl bg-navy-mid p-5 ring-1 ring-gold/30"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <p className="font-heading text-[0.65rem] tracking-[0.2em] text-gold uppercase">
                Manual payment handoff (V1)
              </p>
              <h2 id="pending-admin-payment-title" className="mt-1 text-xl font-bold text-white">
                Owner approved — pending payment
              </h2>
            </div>
            <span className="rounded-full bg-gold/20 px-3 py-1 font-heading text-xs font-semibold tracking-[0.14em] text-gold uppercase">
              {pendingPayment.length} waiting
            </span>
          </div>
          <ul className="mt-4 grid gap-3">
            {pendingPayment.map((item) => (
              <li
                key={item.id}
                data-pending-payment-row={item.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-white/5 p-4 ring-1 ring-white/10"
              >
                <div className="min-w-0">
                  <a href={carHrefFromLabel(item.carId, item.carLabel)} className="text-xs font-semibold text-gold hover:underline">
                    {item.carLabel}
                  </a>
                  <p className="font-bold text-white">{item.title}</p>
                  <p className="mt-1 text-xs text-white/65">
                    Estimate: <strong className="text-white">{item.estimateCents !== null ? formatUsdFromCents(item.estimateCents) : "—"}</strong>
                    {item.vendor ? ` · Vendor: ${item.vendor}` : ""}
                    {item.assigneeName ? ` · Manager: ${item.assigneeName}` : ""}
                  </p>
                </div>
                {onMarkPaidReady ? (
                  <Button
                    type="button"
                    disabled={paymentBusyId === item.id}
                    data-queue-paid-ready-btn={item.id}
                    className="h-10 bg-gold px-4 font-heading text-xs font-bold tracking-[0.16em] text-navy uppercase hover:bg-gold/90"
                    onClick={() => onMarkPaidReady(item.id)}
                  >
                    {paymentBusyId === item.id ? "Confirming…" : "Mark Paid & Ready for Service"}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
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
        <Filter
          label="Owner approval"
          value={filters.ownerApprovalStatus ?? ""}
          onChange={(ownerApprovalStatus) => onFilters({ ...filters, ownerApprovalStatus })}
        >
          <option value="">Any</option>
          {(Object.keys(OWNER_APPROVAL_LABELS) as OwnerApprovalStatus[]).map((status) => (
            <option key={status} value={status}>
              {OWNER_APPROVAL_LABELS[status]}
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
            <MaintenanceRow item={item} actor="admin" selected={detail?.item.id === item.id} onSelect={() => onSelect(item.id)} onStatus={(status, odometerMi) => onStatus?.(item, status, odometerMi)} />
          </div>
        ))}
      </div>
      {detail ? (
        <div
          data-maintenance-detail-anchor={detail.item.id}
          data-maintenance-highlight={highlightDetail ? "true" : undefined}
          className={
            highlightDetail
              ? "scroll-mt-20 rounded-xl ring-2 ring-gold ring-offset-2 ring-offset-navy transition-shadow"
              : "scroll-mt-20"
          }
        >
          <MaintenanceDetail
            detail={detail}
            today={today}
            canRecordExpense={MAINTENANCE_RECORD_EXPENSE_ENABLED}
            canReopen
            apiBase="/api/portal/admin"
            actor="admin"
            onChanged={onChanged}
          />
        </div>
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

const subscribeToNothing = () => () => undefined;
const readSearch = () => window.location.search;
const emptySearch = () => "";

export function MaintenanceFleet({ today }: { today: string }) {
  const [filters, setFilters] = useState<MaintenanceListFilters>({ status: "open" });
  const [blockItems, setBlockItems] = useState<MaintenanceItemJson[]>([]);
  const [list, setList] = useState<MaintenanceListJson | null>(null);
  const [detail, setDetail] = useState<MaintenanceDetailJson | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [thresholdCents, setThresholdCents] = useState<number | null>(null);
  const [thresholdSaving, setThresholdSaving] = useState(false);
  const [thresholdMessage, setThresholdMessage] = useState("");
  const [thresholdError, setThresholdError] = useState("");
  const [paymentBusyId, setPaymentBusyId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [linkLoadFailed, setLinkLoadFailed] = useState(false);
  const [highlightDone, setHighlightDone] = useState(false);
  const [linkSelection, setLinkSelection] = useState<number | null | undefined>(undefined);
  const linkScrolled = useRef(false);
  const linkFilterWidened = useRef(false);

  // Shared link: /admin/maintenance/?item=<id>. Read after hydration (server snapshot is ""),
  // and select it directly so the detail loads by id, even when the item is filtered out,
  // completed/canceled, or past the list cap.
  const search = useSyncExternalStore(subscribeToNothing, readSearch, emptySearch);
  const linkParamPresent = hasMaintenanceItemParam(search);
  const linkedId = maintenanceItemIdFromSearch(search);
  const linkTargetId = linkSelection === undefined ? linkedId : null;
  if (linkSelection === undefined && linkedId !== null && selectedId === null) {
    setSelectedId(linkedId);
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const query = maintenanceListQuery({ ...filters, status: filters.status || "open" });
      const [open, filtered, settings] = await Promise.all([
        portalRequest<MaintenanceListJson>("/api/portal/admin/maintenance?status=open"),
        portalRequest<MaintenanceListJson>(`/api/portal/admin/maintenance${query}`),
        portalRequest<MaintenanceApprovalSettingsJson>("/api/portal/admin/settings/maintenance"),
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
      if (settings.ok && settings.data) {
        setThresholdCents(settings.data.ownerApprovalThresholdCents);
      }
      if (selectedId !== null) {
        const loaded = await portalRequest<MaintenanceDetailJson>(`/api/portal/admin/maintenance/${selectedId}`);
        if (cancelled) return;
        if (loaded.ok && loaded.data) {
          setDetail(loaded.data);
          if (selectedId === linkTargetId) {
            setLinkLoadFailed(false);
            const shown = filtered.data.items.some((item) => item.id === selectedId);
            if (!shown && !linkFilterWidened.current && (filters.status ?? "open") !== "all") {
              linkFilterWidened.current = true;
              setFilters((current) => ({ ...current, status: "all" }));
            }
          }
        } else if (selectedId === linkTargetId) {
          // 404, 403 or any other failure: one uniform message, no item details.
          setDetail(null);
          setLinkLoadFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [filters, reload, selectedId, linkTargetId]);

  // Scroll the linked item's detail into view and highlight it briefly.
  useEffect(() => {
    if (linkTargetId === null || linkScrolled.current || !detail || detail.item.id !== linkTargetId) return;
    const anchor = document.querySelector(`[data-maintenance-detail-anchor="${linkTargetId}"]`);
    if (!anchor) return;
    linkScrolled.current = true;
    anchor.scrollIntoView({ behavior: "smooth", block: "start" });
    const timer = setTimeout(() => setHighlightDone(true), 4000);
    return () => clearTimeout(timer);
  }, [detail, linkTargetId, list]);

  async function handleSaveThreshold(cents: number) {
    setThresholdSaving(true);
    setThresholdMessage("");
    setThresholdError("");
    const res = await portalRequest<MaintenanceApprovalSettingsJson>("/api/portal/admin/settings/maintenance", {
      method: "PATCH",
      body: { ownerApprovalThresholdCents: cents },
    });
    setThresholdSaving(false);
    if (!res.ok || !res.data) {
      setThresholdError(res.error?.fields?.ownerApprovalThresholdCents ?? "Could not save threshold.");
      return;
    }
    setThresholdCents(res.data.ownerApprovalThresholdCents);
    setThresholdMessage(`Saved. Estimates over ${formatUsdFromCents(res.data.ownerApprovalThresholdCents)} now require owner approval.`);
  }

  async function handleStatus(item: MaintenanceItemJson, status: MaintenanceStatus, odometerMi?: number) {
    const body: Record<string, unknown> = { status, expectedVersion: item.version };
    if (odometerMi !== undefined) body.odometerMi = odometerMi;
    if (status === "completed") body.completedDate = today;
    if (status === "canceled") body.resolutionNote = "Canceled from the fleet list.";
    if (status === "blocked") body.blockedReason = "Blocked from the fleet list.";
    if (status === "quoted" && item.estimateCents === null) body.estimateCents = 0;
    if (status === "assigned" && item.assignedManagerId) body.assignedManagerId = item.assignedManagerId;
    const saved = await portalRequest("/api/portal/admin/maintenance/" + item.id, { method: "PATCH", body });
    if (saved.ok) setReload((value) => value + 1);
  }

  async function handleMarkPaidReady(itemId: number) {
    setPaymentBusyId(itemId);
    const res = await portalRequest(`/api/portal/admin/maintenance/${itemId}/mark-paid-ready`, {
      method: "POST",
    });
    setPaymentBusyId(null);
    if (res.ok) setReload((value) => value + 1);
  }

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
      thresholdCents={thresholdCents}
      thresholdSaving={thresholdSaving}
      thresholdMessage={thresholdMessage}
      thresholdError={thresholdError}
      paymentBusyId={paymentBusyId}
      linkNotice={
        (linkParamPresent && linkedId === null) || (linkTargetId !== null && linkLoadFailed)
          ? MAINTENANCE_LINK_UNAVAILABLE
          : ""
      }
      highlightDetail={!highlightDone && linkTargetId !== null && detail?.item.id === linkTargetId}
      onSaveThreshold={handleSaveThreshold}
      onMarkPaidReady={handleMarkPaidReady}
      onFilters={setFilters}
      onSelect={(id) => {
        setLinkSelection(null);
        setSelectedId(id);
      }}
      onChanged={() => setReload((value) => value + 1)}
      onStatus={handleStatus}
    />
  );
}
