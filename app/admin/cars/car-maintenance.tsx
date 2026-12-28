"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { AdminNav } from "@/components/portal/admin-nav";
import {
  PortalField,
  PortalForbidden,
  PortalLogin,
  PortalLogout,
  PortalNotice,
  PortalShell,
  portalInputClass,
} from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { MaintenancePageJson, ServiceType } from "@/lib/portal/car-maintenance-page-shared";
import { SERVICE_TYPE_LABELS, SERVICE_TYPES } from "@/lib/portal/car-maintenance-page-shared";
import { carAdminHref, carMaintenanceHref, maintenancePathFromAdminPath } from "@/lib/portal/car-path";
import { isApexHost } from "@/lib/portal/hosts";
import type { CarJson, PortalErrorJson, SessionJson } from "@/lib/portal/types";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const selectClass = `${portalInputClass} w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 [color-scheme:dark]`;

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "not-admin" }
  | { kind: "error" }
  | { kind: "no-key" }
  | { kind: "not-found" }
  | { kind: "ready" };

function money(cents: number | null): string {
  if (cents === null) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

function fieldsFrom(error: PortalErrorJson | null): Record<string, string> {
  return error?.fields ?? {};
}

function redirectApexToWww(): boolean {
  if (!isApexHost(window.location.hostname)) return false;
  const target = new URL(window.location.href);
  target.hostname = "www.panamericafleet.com";
  target.protocol = "https:";
  window.location.replace(target.toString());
  return true;
}

export function CarMaintenance() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [email, setEmail] = useState("");
  const [car, setCar] = useState<CarJson | null>(null);
  const [page, setPage] = useState<MaintenancePageJson | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [message, setMessage] = useState("");
  const [logForm, setLogForm] = useState({
    serviceDate: "",
    serviceType: "oil" as ServiceType,
    mileage: "",
    cost: "",
    vendor: "",
    notes: "",
    receiptUrl: "",
  });
  const [logErrors, setLogErrors] = useState<Record<string, string>>({});
  const [blockForm, setBlockForm] = useState({ startDate: "", endDate: "", kind: "service", reason: "" });
  const [blockErrors, setBlockErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const parsed = maintenancePathFromAdminPath(window.location.pathname);
    if (redirectApexToWww()) return;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.network || (!session.ok && session.status !== 401 && session.status !== 403)) {
        setGate({ kind: "error" });
        return;
      }
      if (session.status === 401) {
        setGate({ kind: "signed-out" });
        return;
      }
      if (session.status === 403) {
        setGate({ kind: "forbidden", email: session.error?.email });
        return;
      }
      if (!session.data?.owner.isAdmin) {
        setEmail(session.data?.email ?? "");
        setGate({ kind: "not-admin" });
        return;
      }
      setEmail(session.data.email);
      if (!parsed) {
        setGate({ kind: "no-key" });
        return;
      }
      const carResult = await portalRequest<{ car: CarJson }>(
        `/api/portal/admin/cars/by-plate/${encodeURIComponent(parsed)}`
      );
      if (cancelled) return;
      if (carResult.status === 403) {
        setGate({ kind: "not-admin" });
        return;
      }
      if (carResult.status === 404) {
        setGate({ kind: "not-found" });
        return;
      }
      if (!carResult.ok || !carResult.data) {
        setGate({ kind: "error" });
        return;
      }
      const query = new URLSearchParams();
      if (from) query.set("from", from);
      if (to) query.set("to", to);
      const suffix = query.toString() ? "?" + query.toString() : "";
      const pageResult = await portalRequest<MaintenancePageJson>(
        `/api/portal/admin/cars/${carResult.data.car.id}/maintenance-page${suffix}`
      );
      if (cancelled) return;
      if (!pageResult.ok || !pageResult.data) {
        setGate({ kind: "error" });
        return;
      }
      setCar(carResult.data.car);
      setPage(pageResult.data);
      if (!logForm.serviceDate) setLogForm((current) => ({ ...current, serviceDate: pageResult.data!.today }));
      setGate({ kind: "ready" });
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken, from, to]);

  async function saveLog(event: FormEvent) {
    event.preventDefault();
    if (!car) return;
    setSaving(true);
    setMessage("");
    const costCents = logForm.cost.trim() === "" ? null : Math.round(Number(logForm.cost) * 100);
    const result = await portalRequest<{ page: MaintenancePageJson }>(`/api/portal/admin/cars/${car.id}/service-logs`, {
      method: "POST",
      body: {
        serviceDate: logForm.serviceDate,
        serviceType: logForm.serviceType,
        mileage: logForm.mileage.trim() === "" ? null : Number(logForm.mileage),
        costCents: costCents !== null && Number.isFinite(costCents) ? costCents : logForm.cost.trim() === "" ? null : "bad",
        vendor: logForm.vendor,
        notes: logForm.notes,
        receiptUrl: logForm.receiptUrl,
      },
    });
    setSaving(false);
    if (result.status === 503) {
      setMessage("Service history is not switched on yet (database migration pending). Nothing was saved.");
      return;
    }
    if (!result.ok || !result.data) {
      setLogErrors(fieldsFrom(result.error));
      setMessage("Could not save the service log.");
      return;
    }
    setLogErrors({});
    setPage(result.data.page);
    setLogForm({
      serviceDate: result.data.page.today,
      serviceType: "oil",
      mileage: "",
      cost: "",
      vendor: "",
      notes: "",
      receiptUrl: "",
    });
    setMessage("Service logged.");
  }

  async function saveInterval(kind: string, intervalMiles: string, intervalDays: string, lastDate: string, lastMiles: string) {
    if (!car) return;
    setSaving(true);
    setMessage("");
    const result = await portalRequest<MaintenancePageJson>(
      `/api/portal/admin/cars/${car.id}/maintenance-intervals/${kind}`,
      {
        method: "PUT",
        body: {
          intervalMiles: intervalMiles.trim() === "" ? null : Number(intervalMiles),
          intervalDays: intervalDays.trim() === "" ? null : Number(intervalDays),
          lastServiceDate: lastDate.trim() === "" ? null : lastDate,
          lastServiceMiles: lastMiles.trim() === "" ? null : Number(lastMiles),
        },
      }
    );
    setSaving(false);
    if (result.status === 503) {
      setMessage("Intervals are not switched on yet (database migration pending). Nothing was saved.");
      return;
    }
    if (!result.ok || !result.data) {
      setMessage("Could not save that interval.");
      return;
    }
    setPage(result.data);
    setMessage("Interval saved.");
  }

  async function saveBlock(event: FormEvent) {
    event.preventDefault();
    if (!car) return;
    setSaving(true);
    setMessage("");
    const result = await portalRequest(`/api/portal/admin/cars/${car.id}/blocks`, {
      method: "POST",
      body: {
        startDate: blockForm.startDate,
        endDate: blockForm.endDate || blockForm.startDate,
        kind: blockForm.kind,
        reason: blockForm.reason,
      },
    });
    setSaving(false);
    if (result.status === 503) {
      setMessage("Downtime blocks are not switched on yet (database migration pending). Nothing was saved.");
      return;
    }
    if (!result.ok) {
      setBlockErrors(fieldsFrom(result.error));
      setMessage("Could not save the downtime block.");
      return;
    }
    setBlockErrors({});
    setBlockForm({ startDate: "", endDate: "", kind: "service", reason: "" });
    setReloadToken((value) => value + 1);
    setMessage("Downtime saved. The car is unavailable for those dates.");
  }

  async function removeBlock(blockId: number) {
    if (!car) return;
    setSaving(true);
    const result = await portalRequest(`/api/portal/admin/cars/${car.id}/blocks/${blockId}`, { method: "DELETE" });
    setSaving(false);
    if (!result.ok) {
      setMessage("Could not remove that downtime block.");
      return;
    }
    setReloadToken((value) => value + 1);
    setMessage("Downtime removed.");
  }

  if (gate.kind === "signed-out") {
    return <PortalLogin onSuccess={() => setReloadToken((value) => value + 1)} />;
  }
  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;
  if (gate.kind === "not-admin") {
    return (
      <PortalShell eyebrow="403" title="Admin only">
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-white/70">
          {email ? <>Signed in as {email}. </> : null}
          This login is not an admin.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-4">
          <Link href="/owner/" className="font-heading text-sm tracking-[0.16em] text-gold uppercase hover:text-white">
            Your cars
          </Link>
          <PortalLogout onDone={() => setReloadToken((value) => value + 1)} />
        </div>
      </PortalShell>
    );
  }
  if (gate.kind === "loading") {
    return (
      <PortalShell eyebrow="Admin" title="Maintenance">
        <PortalNotice>Loading.</PortalNotice>
      </PortalShell>
    );
  }
  if (gate.kind !== "ready" || !car || !page) {
    return (
      <PortalShell eyebrow="Admin" title="Maintenance">
        <PortalNotice>
          {gate.kind === "not-found" ? "That plate is not on a car in the portal." : "Could not load maintenance. Refresh and try again."}
        </PortalNotice>
      </PortalShell>
    );
  }

  const plateLabel = car.licensePlate.trim() ? car.licensePlate : "No plate";

  return (
    <PortalShell
      eyebrow="Admin"
      title={`${car.year} ${car.make} ${car.model} maintenance`}
      lede={
        <>
          Signed in as {email}. Plate {plateLabel}.
        </>
      }
      actions={<AdminNav current="other" onLogout={() => setReloadToken((value) => value + 1)} />}
    >
      <p className="mt-6 flex flex-wrap gap-4 text-sm">
        <a href={carAdminHref(car)} className="font-heading tracking-[0.16em] text-gold uppercase hover:text-white">
          Back to car
        </a>
        <a href="/admin/maintenance/" className="font-heading tracking-[0.16em] text-gold uppercase hover:text-white">
          Fleet maintenance
        </a>
      </p>
      {message ? <PortalNotice>{message}</PortalNotice> : null}
      {!page.logsAvailable ? (
        <p className="mt-4 text-sm text-white/70" data-schedule-pending>
          Service logs and intervals need migration 0050. Completed work, expenses, and downtime still show.
        </p>
      ) : null}

      <section className="mt-10" aria-labelledby="history-title" data-service-history>
        <h2 id="history-title" className="text-2xl font-bold text-white">
          Service history
        </h2>
        <form
          className="mt-6 flex flex-wrap items-end gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            setReloadToken((value) => value + 1);
          }}
        >
          <PortalField id="history-from" label="From">
            <Input id="history-from" type="date" value={from} onChange={(event) => setFrom(event.target.value)} className={portalInputClass} />
          </PortalField>
          <PortalField id="history-to" label="To">
            <Input id="history-to" type="date" value={to} onChange={(event) => setTo(event.target.value)} className={portalInputClass} />
          </PortalField>
          <Button type="submit" variant="outline" className={secondaryButton}>
            Filter
          </Button>
        </form>
        <p className="mt-4 text-base text-white" data-history-total>
          Period total {money(page.historyTotalCents)}
        </p>
        {page.monthTotals.length > 0 ? (
          <ul className="mt-2 text-sm text-white/70">
            {page.monthTotals.map((row) => (
              <li key={row.month}>
                {row.month}: {money(row.totalCents)}
              </li>
            ))}
          </ul>
        ) : null}
        {page.history.length === 0 ? (
          <p className="mt-6 text-white/70">No maintenance rows in this range.</p>
        ) : (
          <div className="mt-6 overflow-x-auto">
            <table className="w-full min-w-[44rem] text-left text-sm">
              <thead className="text-xs text-white/50">
                <tr>
                  <th className="py-2 pr-3 font-normal">Date</th>
                  <th className="px-3 py-2 font-normal">Type</th>
                  <th className="px-3 py-2 font-normal">Mileage</th>
                  <th className="px-3 py-2 font-normal">Cost</th>
                  <th className="px-3 py-2 font-normal">Vendor</th>
                  <th className="px-3 py-2 font-normal">Notes</th>
                  <th className="py-2 pl-3 font-normal">Receipt</th>
                </tr>
              </thead>
              <tbody>
                {page.history.map((row) => (
                  <tr key={row.key} className="border-t border-white/10 text-white/85" data-history-row>
                    <td className="py-2.5 pr-3 whitespace-nowrap">{row.date}</td>
                    <td className="px-3 py-2.5">{row.typeLabel}</td>
                    <td className="px-3 py-2.5">{row.mileage === null ? "—" : row.mileage.toLocaleString("en-US")}</td>
                    <td className="px-3 py-2.5">{money(row.costCents)}</td>
                    <td className="px-3 py-2.5">{row.vendor ?? "—"}</td>
                    <td className="px-3 py-2.5">{row.notes ?? "—"}</td>
                    <td className="py-2.5 pl-3">
                      {row.receiptUrl ? (
                        <a href={row.receiptUrl} className="text-gold hover:underline" target="_blank" rel="noreferrer">
                          Receipt
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="mt-14" aria-labelledby="log-title">
        <h2 id="log-title" className="text-2xl font-bold text-white">
          Log service
        </h2>
        <form className="mt-6 grid gap-5 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:grid-cols-2 sm:p-8" onSubmit={saveLog}>
          <PortalField id="log-date" label="Date" error={logErrors.serviceDate}>
            <Input id="log-date" type="date" value={logForm.serviceDate} onChange={(event) => setLogForm({ ...logForm, serviceDate: event.target.value })} className={portalInputClass} />
          </PortalField>
          <PortalField id="log-type" label="Type" error={logErrors.serviceType}>
            <select id="log-type" value={logForm.serviceType} onChange={(event) => setLogForm({ ...logForm, serviceType: event.target.value as ServiceType })} className={selectClass}>
              {SERVICE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {SERVICE_TYPE_LABELS[type]}
                </option>
              ))}
            </select>
          </PortalField>
          <PortalField id="log-miles" label="Mileage" error={logErrors.mileage}>
            <Input id="log-miles" inputMode="numeric" value={logForm.mileage} onChange={(event) => setLogForm({ ...logForm, mileage: event.target.value })} className={portalInputClass} />
          </PortalField>
          <PortalField id="log-cost" label="Cost (USD)" error={logErrors.costCents}>
            <Input id="log-cost" inputMode="decimal" value={logForm.cost} onChange={(event) => setLogForm({ ...logForm, cost: event.target.value })} className={portalInputClass} />
          </PortalField>
          <PortalField id="log-vendor" label="Vendor" error={logErrors.vendor}>
            <Input id="log-vendor" value={logForm.vendor} onChange={(event) => setLogForm({ ...logForm, vendor: event.target.value })} className={portalInputClass} />
          </PortalField>
          <PortalField id="log-receipt" label="Receipt link" error={logErrors.receiptUrl}>
            <Input id="log-receipt" value={logForm.receiptUrl} onChange={(event) => setLogForm({ ...logForm, receiptUrl: event.target.value })} className={portalInputClass} />
          </PortalField>
          <div className="sm:col-span-2">
            <PortalField id="log-notes" label="Notes" error={logErrors.notes}>
              <Input id="log-notes" value={logForm.notes} onChange={(event) => setLogForm({ ...logForm, notes: event.target.value })} className={portalInputClass} />
            </PortalField>
          </div>
          <div>
            <Button type="submit" className={primaryButton} disabled={saving}>
              Save service
            </Button>
          </div>
        </form>
      </section>

      <section className="mt-14" aria-labelledby="intervals-title" data-intervals>
        <h2 id="intervals-title" className="text-2xl font-bold text-white">
          Recurring intervals
        </h2>
        <p className="mt-3 text-sm text-white/70">
          Next due is by date, miles, or both. Current mileage {page.currentMiles === null ? "is not on file" : page.currentMiles.toLocaleString("en-US") + " mi"}.
        </p>
        <ul className="mt-6 grid gap-4">
          {page.intervals.map((interval) => (
            <IntervalEditor key={interval.kind} interval={interval} disabled={saving} onSave={saveInterval} />
          ))}
        </ul>
      </section>

      <section className="mt-14" aria-labelledby="downtime-title" data-downtime>
        <h2 id="downtime-title" className="text-2xl font-bold text-white">
          Downtime
        </h2>
        <p className="mt-3 text-sm text-white/70">
          A downtime block writes to the car calendar and makes the car unavailable for those dates.
        </p>
        {!page.blocksAvailable ? (
          <p className="mt-4 text-sm text-white/70">Downtime blocks need migration 0044.</p>
        ) : page.blocks.length === 0 ? (
          <p className="mt-4 text-white/70">No downtime blocks.</p>
        ) : (
          <ul className="mt-4 divide-y divide-white/10">
            {page.blocks.map((block) => (
              <li key={block.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm text-white" data-downtime-row>
                <span>
                  {block.startDate} – {block.endDate} · {block.kind}
                  {block.reason ? " · " + block.reason : ""}
                </span>
                <Button type="button" variant="outline" className={secondaryButton} disabled={saving} onClick={() => removeBlock(block.id)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form className="mt-6 grid gap-5 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:grid-cols-2 sm:p-8" onSubmit={saveBlock}>
          <PortalField id="block-start" label="Start" error={blockErrors.startDate}>
            <Input id="block-start" type="date" value={blockForm.startDate} onChange={(event) => setBlockForm({ ...blockForm, startDate: event.target.value })} className={portalInputClass} />
          </PortalField>
          <PortalField id="block-end" label="End" error={blockErrors.endDate}>
            <Input id="block-end" type="date" value={blockForm.endDate} onChange={(event) => setBlockForm({ ...blockForm, endDate: event.target.value })} className={portalInputClass} />
          </PortalField>
          <PortalField id="block-kind" label="Kind" error={blockErrors.kind}>
            <select id="block-kind" value={blockForm.kind} onChange={(event) => setBlockForm({ ...blockForm, kind: event.target.value })} className={selectClass}>
              <option value="service">Service</option>
              <option value="blocked">Blocked</option>
            </select>
          </PortalField>
          <PortalField id="block-reason" label="Reason" error={blockErrors.reason}>
            <Input id="block-reason" value={blockForm.reason} onChange={(event) => setBlockForm({ ...blockForm, reason: event.target.value })} className={portalInputClass} />
          </PortalField>
          <div>
            <Button type="submit" className={primaryButton} disabled={saving}>
              Add downtime
            </Button>
          </div>
        </form>
      </section>
      <p className="sr-only">{carMaintenanceHref(car)}</p>
    </PortalShell>
  );
}

function IntervalEditor({
  interval,
  disabled,
  onSave,
}: {
  interval: MaintenancePageJson["intervals"][number];
  disabled: boolean;
  onSave: (kind: string, miles: string, days: string, lastDate: string, lastMiles: string) => void;
}) {
  const [miles, setMiles] = useState(interval.intervalMiles === null ? "" : String(interval.intervalMiles));
  const [days, setDays] = useState(interval.intervalDays === null ? "" : String(interval.intervalDays));
  const [lastDate, setLastDate] = useState(interval.lastServiceDate ?? "");
  const [lastMiles, setLastMiles] = useState(interval.lastServiceMiles === null ? "" : String(interval.lastServiceMiles));
  const badge =
    interval.status === "overdue" ? "Overdue" : interval.status === "upcoming" ? "Due soon" : interval.saved ? "On track" : "Not saved";
  return (
    <li className="rounded-xl bg-navy-mid p-5 ring-1 ring-white/10" data-interval={interval.kind}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-xl font-bold text-white">{interval.label}</h3>
        <span className="rounded-full bg-white/10 px-3 py-1 text-xs text-white" data-interval-status={interval.status}>
          {badge}
        </span>
      </div>
      <p className="mt-2 text-sm text-white/70">
        Next due {interval.nextDueDate ?? "—"}
        {interval.nextDueMiles !== null ? " · " + interval.nextDueMiles.toLocaleString("en-US") + " mi" : ""}
      </p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <PortalField id={interval.kind + "-miles"} label="Every (miles)">
          <Input id={interval.kind + "-miles"} inputMode="numeric" value={miles} onChange={(event) => setMiles(event.target.value)} className={portalInputClass} />
        </PortalField>
        <PortalField id={interval.kind + "-days"} label="Every (days)">
          <Input id={interval.kind + "-days"} inputMode="numeric" value={days} onChange={(event) => setDays(event.target.value)} className={portalInputClass} />
        </PortalField>
        <PortalField id={interval.kind + "-last-date"} label="Last service">
          <Input id={interval.kind + "-last-date"} type="date" value={lastDate} onChange={(event) => setLastDate(event.target.value)} className={portalInputClass} />
        </PortalField>
        <PortalField id={interval.kind + "-last-miles"} label="Last miles">
          <Input id={interval.kind + "-last-miles"} inputMode="numeric" value={lastMiles} onChange={(event) => setLastMiles(event.target.value)} className={portalInputClass} />
        </PortalField>
      </div>
      <div className="mt-4">
        <Button type="button" className={primaryButton} disabled={disabled} onClick={() => onSave(interval.kind, miles, days, lastDate, lastMiles)}>
          Save {interval.label}
        </Button>
      </div>
    </li>
  );
}
