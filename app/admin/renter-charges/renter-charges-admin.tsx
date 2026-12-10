"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";

import { portalRequest } from "@/components/portal/api";
import { AdminNav } from "@/components/portal/admin-nav";
import { PortalField, PortalForbidden, PortalLogin, PortalNotice, PortalShell, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import type { RenterChargeAttemptJson, RenterChargeJson, RenterChargeTotals } from "@/lib/portal/renter-charges";
import type { CarJson, SessionJson } from "@/lib/portal/types";

type ListPayload = { totals: RenterChargeTotals; charges: RenterChargeJson[]; limit: number };
type DetailPayload = { charge: RenterChargeJson; attempts: RenterChargeAttemptJson[] };
type Filters = { renter: string; carId: string; booking: string; status: string };

type State =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "error"; message?: string }
  | { kind: "list"; data: ListPayload }
  | { kind: "detail"; data: DetailPayload };

const EMPTY: Filters = { renter: "", carId: "", booking: "", status: "" };

const STATUS_LABEL: Record<string, string> = { open: "Open", paid: "Paid", failed: "Failed", waived: "Waived" };
const STATUS_CLASS: Record<string, string> = {
  open: "bg-white/10 text-white/80 ring-white/20",
  paid: "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30",
  failed: "bg-red/20 text-red-200 ring-red/40",
  waived: "bg-gold/10 text-gold ring-gold/30",
};
const TYPE_LABEL: Record<string, string> = { toll: "Toll", fuel: "Fuel", fee: "Fee", damage: "Damage", other: "Other" };
const PLATFORM_LABEL: Record<string, string> = { wheelbase: "Wheelbase", turo: "Turo", direct: "Direct" };
const BRAND_LABEL: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "Amex", discover: "Discover", other: "Card" };

const controlClass = portalInputClass + " w-full min-w-0 [color-scheme:dark]";

function readQuery(): { id: number | null; filters: Filters } {
  if (typeof window === "undefined") return { id: null, filters: EMPTY };
  const params = new URLSearchParams(window.location.search);
  const id = Number(params.get("id"));
  return {
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
    filters: {
      renter: params.get("renter") ?? "",
      carId: params.get("carId") ?? "",
      booking: params.get("booking") ?? "",
      status: params.get("status") ?? "",
    },
  };
}

function queryFor(filters: Filters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
  const text = params.toString();
  return text ? "?" + text : "";
}

function easternTime(iso: string | null): string {
  if (!iso) return "â";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return (
    date.toLocaleString("en-US", {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }) + " ET"
  );
}

function StatusPill({ status }: { status: string }) {
  return (
    <span className={"inline-block rounded-full px-2 py-0.5 text-xs ring-1 " + (STATUS_CLASS[status] ?? STATUS_CLASS.open)}>
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function RenterChargesAdmin() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  // Read once on the client. The first render shows "Loading." whatever the query is, so nothing visible differs
  // between the static export and the client.
  const [initial] = useState(readQuery);
  const [filters, setFilters] = useState<Filters>(initial.filters);
  const [applied, setApplied] = useState<Filters>(initial.filters);
  const [detailId, setDetailId] = useState<number | null>(initial.id);
  const [cars, setCars] = useState<CarJson[]>([]);

  useEffect(() => {
    const onPop = () => {
      const next = readQuery();
      setFilters(next.filters);
      setApplied(next.filters);
      setDetailId(next.id);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) return setState({ kind: "signed-out" });
      if (session.status === 403) return setState({ kind: "forbidden", email: session.error?.email });
      if (detailId !== null) {
        const result = await portalRequest<DetailPayload>("/api/portal/admin/renter-charges/" + detailId);
        if (cancelled) return;
        if (result.status === 403) return setState({ kind: "forbidden", email: session.data?.email });
        if (result.status === 409) return setState({ kind: "error", message: "Renter charges are not set up yet (migration 0031)." });
        if (!result.ok || !result.data) return setState({ kind: "error" });
        return setState({ kind: "detail", data: result.data });
      }
      const [result, carList] = await Promise.all([
        portalRequest<ListPayload>("/api/portal/admin/renter-charges" + queryFor(applied)),
        portalRequest<{ cars: CarJson[] }>("/api/portal/admin/cars"),
      ]);
      if (cancelled) return;
      if (result.status === 403) return setState({ kind: "forbidden", email: session.data?.email });
      if (result.status === 409) return setState({ kind: "error", message: "Renter charges are not set up yet (migration 0031)." });
      if (!result.ok || !result.data) return setState({ kind: "error" });
      if (carList.ok && carList.data) setCars(carList.data.cars);
      setState({ kind: "list", data: result.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [reload, applied, detailId]);

  const navigate = useCallback((next: Filters, id: number | null) => {
    const query = id !== null ? "?id=" + id : queryFor(next);
    window.history.pushState(null, "", "/admin/renter-charges/" + query);
    setApplied(next);
    setFilters(next);
    setDetailId(id);
  }, []);

  if (state.kind === "signed-out") return <PortalLogin onSuccess={() => setReload((value) => value + 1)} />;
  if (state.kind === "forbidden") return <PortalForbidden email={state.email} />;

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    navigate(filters, null);
  };

  return (
    <PortalShell
      eyebrow="Admin"
      title={state.kind === "detail" ? "Renter charge #" + state.data.charge.id : "Renter charges"}
      lede={
        state.kind === "detail" ? (
          <button type="button" className="text-gold hover:underline" onClick={() => navigate(applied, null)}>
            Back to all renter charges
          </button>
        ) : (
          <>Every incidental charge billed to a renter (tolls, fuel, fees, damage) and each card attempt. Admin only.</>
        )
      }
      actions={<AdminNav current="charges" onLogout={() => setReload((value) => value + 1)} />}
    >
      {state.kind === "loading" ? <PortalNotice>Loading.</PortalNotice> : null}
      {state.kind === "error" ? <PortalNotice>{state.message ?? "Could not load renter charges. Refresh and try again."}</PortalNotice> : null}
      {state.kind === "list" ? (
        <>
          <form onSubmit={onSubmit} className="mt-8 grid gap-4 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:grid-cols-5 sm:p-6" aria-label="Filter renter charges">
            <PortalField id="rc-renter" label="Renter">
              <input id="rc-renter" className={controlClass} value={filters.renter} placeholder="Any renter" onChange={(e) => setFilters({ ...filters, renter: e.target.value })} />
            </PortalField>
            <PortalField id="rc-car" label="Car">
              <select id="rc-car" className={controlClass} value={filters.carId} onChange={(e) => setFilters({ ...filters, carId: e.target.value })}>
                <option value="">All cars</option>
                {cars.map((car) => (
                  <option key={car.id} value={String(car.id)}>
                    {car.year} {car.make} {car.model} Â· {car.licensePlate}
                  </option>
                ))}
              </select>
            </PortalField>
            <PortalField id="rc-booking" label="Booking">
              <input id="rc-booking" className={controlClass} value={filters.booking} placeholder="Booking id" onChange={(e) => setFilters({ ...filters, booking: e.target.value })} />
            </PortalField>
            <PortalField id="rc-status" label="Status">
              <select id="rc-status" className={controlClass} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
                <option value="">Any status</option>
                <option value="open">Open</option>
                <option value="failed">Failed</option>
                <option value="paid">Paid</option>
                <option value="waived">Waived</option>
              </select>
            </PortalField>
            <div className="flex items-end gap-3">
              <Button type="submit" className="h-11 bg-red px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-red/90">
                Filter
              </Button>
              <Button type="button" variant="outline" className="h-11 border-white/25 bg-transparent px-4 font-heading tracking-[0.14em] text-white uppercase hover:bg-white/10 hover:text-white" onClick={() => navigate(EMPTY, null)}>
                Clear
              </Button>
            </div>
          </form>
          <Totals totals={state.data.totals} />
          <ChargeTable charges={state.data.charges} onOpen={(id) => navigate(applied, id)} />
        </>
      ) : null}
      {state.kind === "detail" ? <Detail data={state.data} onBooking={(booking) => navigate({ ...EMPTY, booking }, null)} /> : null}
    </PortalShell>
  );
}

function Totals({ totals }: { totals: RenterChargeTotals }) {
  const cards = [
    { label: "Billed", value: formatUsdFromCents(totals.totalCents), note: totals.count + (totals.count === 1 ? " charge" : " charges") },
    { label: "Paid", value: formatUsdFromCents(totals.paidCents), note: totals.byStatus.paid + " paid in full" },
    { label: "Open", value: formatUsdFromCents(totals.openCents), note: totals.byStatus.open + " open Â· " + totals.byStatus.failed + " failed" },
    { label: "Waived", value: formatUsdFromCents(totals.waivedCents), note: totals.byStatus.waived + " waived" },
  ];
  return (
    <section className="mt-6 grid gap-4 sm:grid-cols-4" aria-label="Totals">
      {cards.map((card) => (
        <div key={card.label} className="rounded-xl bg-navy-mid p-5 ring-1 ring-white/10">
          <p className="font-heading text-xs tracking-[0.16em] text-white/65 uppercase">{card.label}</p>
          <p className="mt-2 text-2xl font-bold text-white tabular-nums">{card.value}</p>
          <p className="mt-1 text-xs text-white/60">{card.note}</p>
        </div>
      ))}
    </section>
  );
}

function ChargeTable({ charges, onOpen }: { charges: RenterChargeJson[]; onOpen: (id: number) => void }) {
  if (charges.length === 0) return <PortalNotice>No renter charges match.</PortalNotice>;
  return (
    <section className="mt-6 overflow-x-auto rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6">
      <table className="w-full min-w-[880px] text-left text-sm text-white">
        <thead className="text-white/65">
          <tr>
            <th className="py-1 pr-2 font-normal">Logged</th>
            <th className="py-1 pr-2 font-normal">Renter</th>
            <th className="py-1 pr-2 font-normal">Car</th>
            <th className="py-1 pr-2 font-normal">Booking</th>
            <th className="py-1 pr-2 font-normal">Type</th>
            <th className="py-1 pr-2 text-right font-normal">Total</th>
            <th className="py-1 pr-2 text-right font-normal">Paid</th>
            <th className="py-1 pr-2 text-right font-normal">Balance</th>
            <th className="py-1 pr-2 font-normal">Status</th>
            <th className="py-1 font-normal" aria-label="Open" />
          </tr>
        </thead>
        <tbody>
          {charges.map((charge) => (
            <tr key={charge.id} className="border-t border-white/10 align-top">
              <td className="py-2 pr-2 whitespace-nowrap text-white/80">{easternTime(charge.createdAt)}</td>
              <td className="py-2 pr-2">{charge.renter}</td>
              <td className="py-2 pr-2">
                {charge.car?.label ?? "Car " + charge.carId}
                {charge.car?.licensePlate ? <span className="block text-xs text-white/60">{charge.car.licensePlate}</span> : null}
              </td>
              <td className="py-2 pr-2 tabular-nums">
                {charge.bookingId ?? "â"}
                <span className="block text-xs text-white/60">{PLATFORM_LABEL[charge.platform] ?? charge.platform}</span>
              </td>
              <td className="py-2 pr-2">
                {TYPE_LABEL[charge.type] ?? charge.type}
                <span className="block max-w-[220px] text-xs text-white/60">{charge.description}</span>
              </td>
              <td className="py-2 pr-2 text-right tabular-nums">{formatUsdFromCents(charge.totalCents)}</td>
              <td className="py-2 pr-2 text-right tabular-nums">{formatUsdFromCents(charge.paidCents)}</td>
              <td className="py-2 pr-2 text-right tabular-nums">{formatUsdFromCents(charge.balanceCents)}</td>
              <td className="py-2 pr-2">
                <StatusPill status={charge.status} />
                <span className="mt-1 block text-xs text-white/60">
                  {charge.attemptCount} {charge.attemptCount === 1 ? "attempt" : "attempts"}
                </span>
              </td>
              <td className="py-2">
                <button type="button" className="font-heading text-xs tracking-[0.14em] text-gold uppercase hover:text-white" onClick={() => onOpen(charge.id)}>
                  View
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const EVIDENCE_LABEL: Record<string, string> = {
  tolls: "Tolls",
  lines: "Line items",
  estimateBasis: "Estimate basis",
  screenshots: "Screenshots",
  sunpassTransactionIds: "SunPass transaction ids",
  sunpass_txn_id: "SunPass transaction id",
  excluded: "Excluded",
  taxNote: "Tax",
  note: "Note",
};

/** Shown without a label inside an evidence line: the value speaks for itself. */
const BARE_EVIDENCE_KEYS = new Set(["label", "plaza", "date", "time", "amountCents"]);

function evidenceLabel(key: string): string {
  return EVIDENCE_LABEL[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
}

function evidenceScalar(key: string, value: unknown): string {
  if (/Cents$/.test(key) && typeof value === "number") return formatUsdFromCents(value);
  return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}

/** One evidence item: a plain value, a list, or an object shown as "key value" pairs (amounts in dollars). */
function EvidenceValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <>â</>;
  if (typeof value !== "object") return <>{String(value)}</>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <>None</>;
    return (
      <ul className="space-y-1">
        {value.map((item, index) => (
          <li key={index}>
            <EvidenceValue value={item} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <span>
      {Object.entries(value as Record<string, unknown>)
        .map(([key, inner]) => (BARE_EVIDENCE_KEYS.has(key) ? "" : evidenceLabel(key) + " ") + evidenceScalar(key, inner))
        .join(" Â· ")}
    </span>
  );
}

function Detail({ data, onBooking }: { data: DetailPayload; onBooking: (booking: string) => void }) {
  const { charge, attempts } = data;
  const rows: [string, ReactNode][] = [
    ["Renter", charge.renter],
    ["Car", (charge.car?.label ?? "Car " + charge.carId) + (charge.car?.licensePlate ? " Â· " + charge.car.licensePlate : "")],
    [
      "Booking",
      charge.bookingId ? (
        <button type="button" className="text-gold hover:underline" onClick={() => onBooking(charge.bookingId as string)}>
          {PLATFORM_LABEL[charge.platform] ?? charge.platform} {charge.bookingId} Â· all charges for this booking
        </button>
      ) : (
        PLATFORM_LABEL[charge.platform] ?? charge.platform
      ),
    ],
    ["Type", TYPE_LABEL[charge.type] ?? charge.type],
    ["Description", charge.description],
    ["Logged", easternTime(charge.createdAt) + " by " + charge.createdBy],
    ["Last change", charge.updatedBy ? easternTime(charge.updatedAt) + " by " + charge.updatedBy : "â"],
  ];
  if (charge.statusNote) rows.push(["Status note", charge.statusNote]);
  return (
    <>
      <section className="mt-8 grid gap-4 sm:grid-cols-4" aria-label="Amounts">
        {[
          ["Amount", formatUsdFromCents(charge.amountCents)],
          ["Tax", formatUsdFromCents(charge.taxCents)],
          ["Paid", formatUsdFromCents(charge.paidCents)],
          ["Balance", formatUsdFromCents(charge.balanceCents)],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl bg-navy-mid p-5 ring-1 ring-white/10">
            <p className="font-heading text-xs tracking-[0.16em] text-white/65 uppercase">{label}</p>
            <p className="mt-2 text-2xl font-bold text-white tabular-nums">{value}</p>
          </div>
        ))}
      </section>
      <section className="mt-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-bold text-white">Charge</h2>
          <StatusPill status={charge.status} />
          <span className="text-sm text-white/65">Total {formatUsdFromCents(charge.totalCents)}</span>
        </div>
        <dl className="mt-4 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[160px_1fr]">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-white/65">{label}</dt>
              <dd className="text-white">{value}</dd>
            </div>
          ))}
        </dl>
        <h3 className="mt-6 font-heading text-xs tracking-[0.16em] text-white/65 uppercase">Evidence</h3>
        {charge.evidence ? (
          <dl className="mt-2 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[160px_1fr]">
            {Object.entries(charge.evidence).map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-white/65">{evidenceLabel(key)}</dt>
                <dd className="text-white/90 wrap-anywhere">
                  <EvidenceValue value={value} />
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-2 text-sm text-white/60">No evidence attached.</p>
        )}
      </section>
      <section className="mt-6 overflow-x-auto rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6">
        <h2 className="text-lg font-bold text-white">Card attempts</h2>
        <p className="mt-1 text-xs text-white/60">Card brand and last 4 digits only. Full card numbers are never stored.</p>
        {attempts.length === 0 ? (
          <p className="mt-4 text-sm text-white/70">No attempts yet.</p>
        ) : (
          <table className="mt-4 w-full min-w-[640px] text-left text-sm text-white">
            <thead className="text-white/65">
              <tr>
                <th className="py-1 pr-2 font-normal">When</th>
                <th className="py-1 pr-2 font-normal">Card</th>
                <th className="py-1 pr-2 text-right font-normal">Amount</th>
                <th className="py-1 pr-2 font-normal">Result</th>
                <th className="py-1 pr-2 font-normal">Error</th>
                <th className="py-1 font-normal">By</th>
              </tr>
            </thead>
            <tbody>
              {attempts.map((attempt) => (
                <tr key={attempt.id} className="border-t border-white/10 align-top">
                  <td className="py-2 pr-2 whitespace-nowrap">{easternTime(attempt.attemptedAt)}</td>
                  <td className="py-2 pr-2 whitespace-nowrap">
                    {BRAND_LABEL[attempt.cardBrand] ?? attempt.cardBrand} Â·Â·Â·Â· {attempt.cardLast4}
                  </td>
                  <td className="py-2 pr-2 text-right tabular-nums">{formatUsdFromCents(attempt.amountCents)}</td>
                  <td className="py-2 pr-2">
                    <span
                      className={
                        "inline-block rounded-full px-2 py-0.5 text-xs ring-1 " +
                        (attempt.result === "success" ? STATUS_CLASS.paid : STATUS_CLASS.failed)
                      }
                    >
                      {attempt.result === "success" ? "Success" : attempt.result === "declined" ? "Declined" : "Error"}
                    </span>
                  </td>
                  <td className="py-2 pr-2 text-white/80">{attempt.error ?? "â"}</td>
                  <td className="py-2 text-white/70">{attempt.createdBy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <p className="mt-6 text-sm text-white/60">
        <Link href="/admin/reconciliation/" className="text-gold hover:underline">
          Wheelbase reconciliation
        </Link>{" "}
        links each booking to its charges.
      </p>
    </>
  );
}
