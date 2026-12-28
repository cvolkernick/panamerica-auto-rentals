"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import { MaintenanceDetail } from "@/components/portal/maintenance/maintenance-detail";
import { MaintenanceForm, blankMaintenanceForm, type MaintenanceFormValues } from "@/components/portal/maintenance/maintenance-form";
import { MaintenanceRow } from "@/components/portal/maintenance/maintenance-row";
import { MaintenanceSummary } from "@/components/portal/maintenance/maintenance-summary";
import { formatMiles } from "@/components/portal/maintenance/maintenance-row";
import { latestCompletedOilChange, nextOilChangeDueMi, ODOMETER_INPUT_ERROR, parseOdometerInput } from "@/lib/portal/maintenance";
import {
  createAssigneeBody,
  createAssigneeOptions,
  defaultCreateAssignee,
  isTerminal,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  maintenanceWriteFeedback,
  type MaintenanceStatus,
} from "@/lib/portal/maintenance-display";
import type { MaintenanceDetailJson, MaintenanceItemJson, MaintenanceListJson, SessionJson } from "@/lib/portal/types";

export type MaintenanceView =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "migration_pending" }
  | { kind: "ready"; list: MaintenanceListJson; detail: MaintenanceDetailJson | null };

export function MaintenancePanelView({
  state,
  actor,
  today,
  adding,
  form,
  formErrors,
  formMessage,
  canRecordExpense,
  canReopen,
  apiBase,
  viewerUserId = null,
  statusMessage = "",
  stale = false,
  highlightItemId = null,
  onToggleAdd,
  onForm,
  onCreate,
  onSelect,
  onStatus,
  onChanged,
  onReload,
}: {
  state: MaintenanceView;
  actor: "admin" | "manager";
  today: string;
  adding: boolean;
  form: MaintenanceFormValues;
  formErrors: Record<string, string>;
  formMessage: string;
  canRecordExpense: boolean;
  canReopen: boolean;
  apiBase: string;
  viewerUserId?: number | null;
  statusMessage?: string;
  stale?: boolean;
  /** Item opened from a shared link: its detail gets a brief highlight. */
  highlightItemId?: number | null;
  onToggleAdd: () => void;
  onForm: (values: MaintenanceFormValues) => void;
  onCreate: (event: FormEvent) => void;
  onSelect: (id: number) => void;
  onStatus: (item: MaintenanceItemJson, status: MaintenanceStatus, odometerMi?: number) => void;
  onChanged: () => void;
  onReload?: () => void;
}) {
  return (
    <section className="mt-14" aria-labelledby="maintenance-title" data-maintenance-panel>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="maintenance-title" className="text-2xl font-bold text-white">
          Maintenance
        </h2>
        {state.kind === "ready" ? (
          <button type="button" className="text-sm text-gold hover:underline" onClick={onToggleAdd}>
            {adding ? "Close" : "Add item"}
          </button>
        ) : null}
      </div>
      {state.kind === "loading" ? <p className="mt-4 text-base text-white/70">Loading maintenance.</p> : null}
      {state.kind === "error" ? (
        <p className="mt-4 text-base text-white/70" data-maintenance-error>
          Could not load maintenance.
        </p>
      ) : null}
      {state.kind === "migration_pending" ? (
        <p className="mt-4 text-base text-white/70" data-maintenance-pending>
          Maintenance is not available yet. The database update has not been applied.
        </p>
      ) : null}
      {state.kind === "ready" ? (
        <div className="mt-6 grid gap-6">
          <MaintenanceSummary summary={state.list.summary} />
          <OilChangeReadout items={state.list.items} />
          {statusMessage ? (
            <p className="text-sm text-white/80" data-maintenance-status-message>
              {statusMessage}{" "}
              {stale && onReload ? (
                <Button
                  type="button"
                  className="h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white"
                  data-maintenance-reload
                  onClick={onReload}
                >
                  Reload
                </Button>
              ) : null}
            </p>
          ) : null}
          {adding ? (
            <MaintenanceForm
              values={form}
              errors={formErrors}
              message={formMessage}
              today={today}
              submitting={false}
              assigneeOptions={createAssigneeOptions(state.list)}
              onChange={onForm}
              onSubmit={onCreate}
            />
          ) : null}
          <OpenList items={state.list.items.filter((item) => !isTerminal(item.status))} actor={actor} selectedId={state.detail?.item.id ?? null} onSelect={onSelect} onStatus={onStatus} />
          <History items={state.list.items.filter((item) => isTerminal(item.status))} actor={actor} selectedId={state.detail?.item.id ?? null} onSelect={onSelect} onStatus={onStatus} />
          {state.detail ? (
            <div
              data-maintenance-detail-anchor={state.detail.item.id}
              data-maintenance-highlight={highlightItemId === state.detail.item.id ? "true" : undefined}
              className={
                highlightItemId === state.detail.item.id
                  ? "scroll-mt-20 rounded-xl ring-2 ring-gold ring-offset-2 ring-offset-navy transition-shadow"
                  : "scroll-mt-20"
              }
            >
            <MaintenanceDetail
              detail={state.detail}
              today={today}
              canRecordExpense={canRecordExpense}
              canReopen={canReopen}
              apiBase={apiBase}
              actor={actor}
              viewerUserId={viewerUserId}
              onChanged={onChanged}
            />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function OpenList({
  items,
  actor,
  selectedId,
  onSelect,
  onStatus,
}: {
  items: MaintenanceItemJson[];
  actor: "admin" | "manager";
  selectedId: number | null;
  onSelect: (id: number) => void;
  onStatus: (item: MaintenanceItemJson, status: MaintenanceStatus, odometerMi?: number) => void;
}) {
  if (items.length === 0) {
    return (
      <p className="text-base text-white/70" data-maintenance-empty>
        No open maintenance items.
      </p>
    );
  }
  return (
    <div className="grid gap-3" data-maintenance-open>
      {items.map((item) => (
        <MaintenanceRow
          key={item.id}
          item={item}
          actor={actor}
          selected={item.id === selectedId}
          onSelect={() => onSelect(item.id)}
          onStatus={(status, odometerMi) => onStatus(item, status, odometerMi)}
        />
      ))}
    </div>
  );
}

function History({
  items,
  actor,
  selectedId,
  onSelect,
  onStatus,
}: {
  items: MaintenanceItemJson[];
  actor: "admin" | "manager";
  selectedId: number | null;
  onSelect: (id: number) => void;
  onStatus: (item: MaintenanceItemJson, status: MaintenanceStatus, odometerMi?: number) => void;
}) {
  if (items.length === 0) return null;
  return (
    <details data-maintenance-history>
      <summary className="cursor-pointer text-sm text-white/70">Completed and canceled</summary>
      <div className="mt-3 grid gap-3">
        {items.map((item) => (
          <MaintenanceRow
            key={item.id}
            item={item}
            actor={actor}
            selected={item.id === selectedId}
            onSelect={() => onSelect(item.id)}
            onStatus={(status, odometerMi) => onStatus(item, status, odometerMi)}
          />
        ))}
      </div>
    </details>
  );
}

export function MaintenancePanel({
  apiBase,
  carId,
  actor,
  today,
  initialItemId = null,
  openHistory = false,
}: {
  apiBase: string;
  carId: number;
  actor: "admin" | "manager";
  today: string;
  /** Item to open on load (shared link). */
  initialItemId?: number | null;
  /** Open the "Completed and canceled" list on load (shared link to a closed item). */
  openHistory?: boolean;
}) {
  const [state, setState] = useState<MaintenanceView>({ kind: "loading" });
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(() => blankMaintenanceForm(today));
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [formMessage, setFormMessage] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [stale, setStale] = useState(false);
  const [viewerUserId, setViewerUserId] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(initialItemId);
  const [reload, setReload] = useState(0);
  const [highlightItemId, setHighlightItemId] = useState<number | null>(null);
  const linkHandled = useRef(false);
  const sectionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (!cancelled && session.ok && session.data) setViewerUserId(session.data.owner.id);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const list = await portalRequest<MaintenanceListJson>(`${apiBase}/cars/${carId}/maintenance?status=all`);
      if (cancelled) return;
      if (list.status === 409 && list.error?.reason === "migration_pending") {
        setState({ kind: "migration_pending" });
        return;
      }
      if (!list.ok || !list.data) {
        setState({ kind: "error" });
        return;
      }
      let detail: MaintenanceDetailJson | null = null;
      if (selectedId !== null) {
        const loaded = await portalRequest<MaintenanceDetailJson>(`${apiBase}/maintenance/${selectedId}`);
        if (loaded.ok && loaded.data) detail = loaded.data;
      }
      if (!cancelled) setState({ kind: "ready", list: list.data, detail });
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBase, carId, reload, selectedId]);

  // Shared link: once the linked item's detail is showing, open history if needed, scroll and highlight.
  useEffect(() => {
    if (initialItemId === null || linkHandled.current || state.kind !== "ready") return;
    if (!state.detail || state.detail.item.id !== initialItemId) return;
    const root = sectionRef.current;
    if (!root) return;
    linkHandled.current = true;
    if (openHistory) {
      const history = root.querySelector<HTMLDetailsElement>("details[data-maintenance-history]");
      if (history) history.open = true;
    }
    const anchor = root.querySelector(`[data-maintenance-detail-anchor="${initialItemId}"]`) ?? root;
    anchor.scrollIntoView({ behavior: "smooth", block: "start" });
    setHighlightItemId(initialItemId);
    const timer = setTimeout(() => setHighlightItemId(null), 4000);
    return () => clearTimeout(timer);
  }, [state, initialItemId, openHistory]);

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    const odometerMi = parseOdometerInput(form.odometer ?? "");
    if (odometerMi === undefined) {
      setFormErrors({ odometerMi: ODOMETER_INPUT_ERROR });
      setFormMessage("Could not save. Your entry is still in the form.");
      return;
    }
    const saved = await portalRequest<{ item: MaintenanceItemJson }>(`${apiBase}/cars/${carId}/maintenance`, {
      method: "POST",
      body: {
        title: form.title,
        category: form.category,
        priority: form.priority,
        rentalImpact: form.rentalImpact,
        dueDate: form.dueDate || null,
        description: form.description || null,
        ...(odometerMi === null ? {} : { odometerMi }),
        ...createAssigneeBody(form.assignedManagerId),
      },
    });
    if (!saved.ok) {
      setFormErrors(saved.error?.fields ?? {});
      setFormMessage("Could not save. Your entry is still in the form.");
      return;
    }
    const current = state.kind === "ready" ? state.list : null;
    setForm({ ...blankMaintenanceForm(today), assignedManagerId: defaultCreateAssignee(current) });
    setFormErrors({});
    setFormMessage("");
    setAdding(false);
    setReload((value) => value + 1);
  }

  async function onStatus(item: MaintenanceItemJson, status: MaintenanceStatus, odometerMi?: number) {
    const body: Record<string, unknown> = { status, expectedVersion: item.version };
    if (odometerMi !== undefined) body.odometerMi = odometerMi;
    if (status === "completed") body.completedDate = today;
    if (status === "canceled") body.resolutionNote = "Canceled from the car panel.";
    if (status === "blocked") body.blockedReason = "Blocked from the car panel.";
    if (status === "quoted" && item.estimateCents === null) body.estimateCents = 0;
    if (status === "assigned" && item.assignedManagerId) body.assignedManagerId = item.assignedManagerId;
    const saved = await portalRequest(`${apiBase}/maintenance/${item.id}`, { method: "PATCH", body });
    if (!saved.ok) {
      const feedback = maintenanceWriteFeedback(saved);
      setStatusMessage(feedback.message);
      setStale(feedback.kind === "stale");
      return;
    }
    setStatusMessage("");
    setStale(false);
    setReload((value) => value + 1);
  }

  return (
    <div ref={sectionRef} data-maintenance-panel-car={carId}>
    <MaintenancePanelView
      state={state}
      highlightItemId={highlightItemId}
      actor={actor}
      today={today}
      adding={adding}
      form={form}
      formErrors={formErrors}
      formMessage={formMessage}
      canRecordExpense={actor === "admin" && MAINTENANCE_RECORD_EXPENSE_ENABLED}
      canReopen={actor === "admin"}
      apiBase={apiBase}
      viewerUserId={viewerUserId}
      statusMessage={statusMessage}
      stale={stale}
      onToggleAdd={() => {
        if (!adding) {
          const current = state.kind === "ready" ? state.list : null;
          setForm((values) => ({ ...values, assignedManagerId: defaultCreateAssignee(current) }));
        }
        setAdding((value) => !value);
      }}
      onForm={setForm}
      onCreate={onCreate}
      onSelect={(id) => setSelectedId(id)}
      onStatus={onStatus}
      onChanged={() => setReload((value) => value + 1)}
      onReload={() => {
        setStatusMessage("");
        setStale(false);
        setReload((value) => value + 1);
      }}
    />
    </div>
  );
}

const OIL_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-28" -> "Dec 28, 2026". */
export function formatOilChangeDate(date: string | null): string {
  if (!date || !DATE_RE.test(date)) return "";
  const [y, m, d] = date.split("-").map(Number);
  return OIL_MONTHS[m - 1] + " " + d + ", " + y;
}
const DATE_RE = new RegExp("^[0-9]{4}-[0-9]{2}-[0-9]{2}$");

/** Car maintenance header readout: last completed oil change mileage/date and the next due mileage. */
export function OilChangeReadout({ items }: { items: MaintenanceItemJson[] }) {
  const last = latestCompletedOilChange(items);
  if (!last || last.odometerMi === null) return null;
  const due = nextOilChangeDueMi(last);
  const when = formatOilChangeDate(last.completedDate);
  return (
    <p className="rounded-lg bg-white/5 px-3 py-2 text-sm text-white/85 ring-1 ring-white/10" data-oil-change-header>
      <span className="font-semibold text-white">Last oil change:</span> {formatMiles(last.odometerMi)}
      {when ? " (" + when + ")" : ""}
      {due !== null ? (
        <>
          {" · "}
          <span className="font-semibold text-gold">Next due: {formatMiles(due)}</span>
        </>
      ) : null}
    </p>
  );
}
