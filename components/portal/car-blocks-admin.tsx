"use client";

import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CarBlockJson } from "@/lib/portal/car-blocks";
import { formatMonthLabel } from "@/lib/portal/ledger";
import type { MaintenanceListJson, PortalErrorJson } from "@/lib/portal/types";

const controlClass = portalInputClass + " w-full min-w-0 [color-scheme:dark]";
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

type BlocksResponse = { carId: number; blocks: CarBlockJson[]; blocksAvailable: boolean };

function monthEnd(month: string): string {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return month + "-" + String(last).padStart(2, "0");
}

function shortDate(date: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(
    new Date(date + "T00:00:00Z")
  );
}

function rangeText(block: Pick<CarBlockJson, "startDate" | "endDate">): string {
  return block.startDate === block.endDate ? shortDate(block.startDate) : shortDate(block.startDate) + " – " + shortDate(block.endDate);
}

function errorText(error: PortalErrorJson | null, status: number): string {
  if (status === 503) return "Service and blocked days are not switched on yet (database migration pending). Nothing was saved.";
  if (error?.fields) {
    const messages = Object.values(error.fields).filter(Boolean);
    if (messages.length > 0) return messages.join(" ");
  }
  if (status === 404) return "That block is no longer there. Reload the page.";
  return "Could not save that change. Nothing was changed.";
}

/**
 * Admin-only (FE-156): list, add and remove service / blocked date ranges for one car, shown on the car
 * utilization calendar. Lists every block that touches the displayed month.
 */
export function CarBlocksAdmin({
  carId,
  month,
  onChanged,
  onShowMonth,
}: {
  carId: number;
  month: string | null;
  onChanged: () => void;
  onShowMonth: (month: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ key: string; data: BlocksResponse | null } | null>(null);
  const [token, setToken] = useState(0);
  const [items, setItems] = useState<{ id: number; title: string; status: string }[]>([]);
  const [kind, setKind] = useState<"service" | "blocked">("service");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [maintenanceItemId, setMaintenanceItemId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const key = carId + ":" + (month ?? "") + ":" + token;

  useEffect(() => {
    if (!month || !MONTH.test(month)) return;
    let cancelled = false;
    (async () => {
      const result = await portalRequest<BlocksResponse>(
        "/api/portal/admin/cars/" + carId + "/blocks?from=" + month + "-01&to=" + monthEnd(month)
      );
      if (cancelled) return;
      setLoaded({ key: carId + ":" + month + ":" + token, data: result.ok && result.data ? result.data : null });
    })();
    return () => {
      cancelled = true;
    };
  }, [carId, month, token]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<MaintenanceListJson>("/api/portal/admin/cars/" + carId + "/maintenance");
      if (cancelled || !result.ok || !result.data) return;
      setItems(result.data.items.map((item) => ({ id: item.id, title: item.title, status: item.status })));
    })();
    return () => {
      cancelled = true;
    };
  }, [carId]);

  const current = loaded?.key === key ? loaded : null;
  const data = current?.data ?? null;
  const monthLabel = month && MONTH.test(month) ? formatMonthLabel(month) : "this month";
  const itemTitle = (id: number | null) => (id === null ? null : items.find((item) => item.id === id)?.title ?? null);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!startDate) {
      setError("Pick a start date.");
      return;
    }
    setBusy(true);
    const body: Record<string, unknown> = { startDate, endDate: endDate || startDate, kind };
    if (reason.trim()) body.reason = reason.trim();
    if (note.trim()) body.note = note.trim();
    if (maintenanceItemId) body.maintenanceItemId = Number(maintenanceItemId);
    const result = await portalRequest<{ block: CarBlockJson }>("/api/portal/admin/cars/" + carId + "/blocks", {
      method: "POST",
      body,
    });
    setBusy(false);
    if (!result.ok || !result.data) {
      setError(errorText(result.error, result.status));
      return;
    }
    const block = result.data.block;
    setNotice("Added " + (block.kind === "service" ? "service" : "blocked") + " days: " + rangeText(block) + ".");
    setStartDate("");
    setEndDate("");
    setReason("");
    setNote("");
    setMaintenanceItemId("");
    setToken((value) => value + 1);
    onChanged();
    const blockMonth = block.startDate.slice(0, 7);
    if (month && blockMonth !== month && block.endDate.slice(0, 7) !== month) onShowMonth(blockMonth);
  }

  async function remove(block: CarBlockJson) {
    setError(null);
    setNotice(null);
    setBusy(true);
    const result = await portalRequest<{ deleted: CarBlockJson }>(
      "/api/portal/admin/cars/" + carId + "/blocks/" + block.id,
      { method: "DELETE" }
    );
    setBusy(false);
    if (!result.ok) {
      setError(errorText(result.error, result.status));
      return;
    }
    setNotice("Removed " + (block.kind === "service" ? "service" : "blocked") + " days: " + rangeText(block) + ".");
    setToken((value) => value + 1);
    onChanged();
  }

  const id = (name: string) => "car-block-" + name + "-" + carId;

  return (
    <div id="car-blocks" className="mt-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" data-car-blocks>
      <h3 className="font-heading text-xs tracking-[0.16em] text-gold uppercase">Service and blocked days</h3>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-white/70">
        Mark days this car is in for service or held off the calendar. They show on this calendar and on the
        owner&apos;s utilization view, including upcoming days. Utilization itself does not change.
      </p>

      {data && !data.blocksAvailable ? (
        <p className="mt-4 text-sm text-white/60">Service and blocked days are not switched on yet.</p>
      ) : null}
      {current && !data ? <p className="mt-4 text-sm text-white/60">Could not load service and blocked days.</p> : null}
      {data && data.blocksAvailable ? (
        data.blocks.length === 0 ? (
          <p className="mt-4 text-sm text-white/60">No service or blocked days in {monthLabel}.</p>
        ) : (
          <ul className="mt-4 divide-y divide-white/5" aria-label={"Service and blocked days in " + monthLabel}>
            {data.blocks.map((block) => {
              const title = itemTitle(block.maintenanceItemId);
              return (
                <li key={block.id} className="flex flex-wrap items-center justify-between gap-3 py-3" data-car-block={block.id}>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-white">
                      <span
                        className={
                          "mr-2 inline-block rounded px-2 py-0.5 text-xs uppercase tracking-wide " +
                          (block.kind === "service" ? "bg-red/20 text-[#ff8a94]" : "bg-[#f5a524]/20 text-[#f5c26b]")
                        }
                      >
                        {block.kind === "service" ? "Service" : "Blocked"}
                      </span>
                      {rangeText(block)}
                    </p>
                    <p className="mt-1 text-xs text-white/60">
                      {[
                        block.reason,
                        block.note,
                        block.maintenanceItemId !== null
                          ? "Maintenance #" + block.maintenanceItemId + (title ? ": " + title : "")
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "No reason given"}
                    </p>
                  </div>
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => remove(block)}>
                    Remove
                  </Button>
                </li>
              );
            })}
          </ul>
        )
      ) : null}

      <form className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" onSubmit={create} aria-label="Add service or blocked days">
        <PortalField id={id("kind")} label="Type">
          <select
            id={id("kind")}
            value={kind}
            onChange={(event) => setKind(event.target.value === "blocked" ? "blocked" : "service")}
            className={controlClass}
          >
            <option value="service">Service</option>
            <option value="blocked">Blocked</option>
          </select>
        </PortalField>
        <PortalField id={id("start")} label="Start date">
          <Input id={id("start")} type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} className={controlClass} required />
        </PortalField>
        <PortalField id={id("end")} label="End date (optional, same day if blank)">
          <Input id={id("end")} type="date" value={endDate} min={startDate || undefined} onChange={(event) => setEndDate(event.target.value)} className={controlClass} />
        </PortalField>
        <PortalField id={id("reason")} label="Reason (optional)">
          <Input id={id("reason")} type="text" maxLength={200} value={reason} onChange={(event) => setReason(event.target.value)} className={controlClass} />
        </PortalField>
        <PortalField id={id("note")} label="Note (optional)">
          <Input id={id("note")} type="text" maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} className={controlClass} />
        </PortalField>
        <PortalField id={id("maintenance")} label="Maintenance item (optional)">
          <select
            id={id("maintenance")}
            value={maintenanceItemId}
            onChange={(event) => setMaintenanceItemId(event.target.value)}
            className={controlClass}
          >
            <option value="">None</option>
            {items.map((item) => (
              <option key={item.id} value={String(item.id)}>
                #{item.id} {item.title} ({item.status.replace(/_/g, " ")})
              </option>
            ))}
          </select>
        </PortalField>
        <div className="flex items-end">
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Add days"}
          </Button>
        </div>
      </form>
      {error ? (
        <p className="mt-3 text-sm text-[#ff8a94]" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="mt-3 text-sm text-white/70" role="status">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
