"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { AdminNav } from "@/components/portal/admin-nav";
import { PortalForbidden, PortalLogin, PortalNotice, PortalShell } from "@/components/portal/ui";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import type { ReconciliationRow } from "@/lib/portal/reconcile";
import type { SessionJson } from "@/lib/portal/types";

type Payload = { ready: boolean; flagAfterDays: number; rows: ReconciliationRow[] };

type State =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "error" }
  | { kind: "ready"; data: Payload };

const STATUS_LABEL = { flagged: "Flagged", open: "Open", settled: "Settled" } as const;
const STATUS_CLASS = {
  flagged: "bg-red/20 text-red-200 ring-red/40",
  open: "bg-white/10 text-white/80 ring-white/20",
  settled: "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30",
} as const;

export function ReconciliationAdmin() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) return setState({ kind: "signed-out" });
      if (session.status === 403) return setState({ kind: "forbidden", email: session.error?.email });
      const result = await portalRequest<Payload>("/api/portal/admin/wheelbase-reconciliation");
      if (cancelled) return;
      if (result.status === 403) return setState({ kind: "forbidden", email: session.data?.email });
      if (!result.ok || !result.data) return setState({ kind: "error" });
      setState({ kind: "ready", data: result.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [reload]);

  if (state.kind === "signed-out") return <PortalLogin onSuccess={() => setReload((value) => value + 1)} />;
  if (state.kind === "forbidden") return <PortalForbidden email={state.email} />;

  return (
    <PortalShell
      eyebrow="Admin"
      title="Wheelbase reconciliation"
      lede={
        <>
          Each Wheelbase trip from November 1, 2026, tied to the payouts Wheelbase deposited. Flagged trips come
          first. <Link href="/admin/imports/" className="text-gold hover:underline">Back to trip import</Link>
        </>
      }
      actions={<AdminNav current="imports" onLogout={() => setReload((value) => value + 1)} />}
    >
      {state.kind === "loading" ? <PortalNotice>Loading.</PortalNotice> : null}
      {state.kind === "error" ? <PortalNotice>Could not load reconciliation. Refresh and try again.</PortalNotice> : null}
      {state.kind === "ready" ? <Table data={state.data} /> : null}
    </PortalShell>
  );
}

function Table({ data }: { data: Payload }) {
  if (!data.ready) return <PortalNotice>Payments are not stored yet (migration 0027 has not been applied).</PortalNotice>;
  if (data.rows.length === 0) return <PortalNotice>No Wheelbase payments on file yet.</PortalNotice>;
  return (
    <section className="mt-8 overflow-x-auto rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8">
      <p className="text-sm text-white/65">
        Open: not ended, or still short for up to {data.flagAfterDays} days after the end. Settled: ended and paid to
        the cent. Flagged: overpaid, short more than {data.flagAfterDays} days after the end, or no matching trip.
      </p>
      <table className="mt-4 w-full min-w-[720px] text-left text-sm">
        <thead className="text-white/65">
          <tr>
            <th className="py-1 pr-2 font-normal">Booking</th>
            <th className="py-1 pr-2 font-normal">Car</th>
            <th className="py-1 pr-2 font-normal">Dates</th>
            <th className="py-1 pr-2 text-right font-normal">Trip total</th>
            <th className="py-1 pr-2 text-right font-normal">Deposited</th>
            <th className="py-1 pr-2 text-right font-normal">Still to come</th>
            <th className="py-1 font-normal">Status</th>
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => (
            <tr key={row.bookingId} className="border-t border-white/10 align-top">
              <td className="py-1.5 pr-2 tabular-nums">
                {row.bookingId}
                <Link
                  href={"/admin/renter-charges/?booking=" + encodeURIComponent(row.bookingId)}
                  className="mt-1 block text-xs text-gold hover:underline"
                >
                  Renter charges
                </Link>
              </td>
              <td className="py-1.5 pr-2">{row.licensePlate ?? "—"}</td>
              <td className="py-1.5 pr-2">
                {row.startDate ? row.startDate + (row.endDate ? " – " + row.endDate : "") : "—"}
              </td>
              <td className="py-1.5 pr-2 text-right tabular-nums">
                {row.tripPayoutCents === null ? "—" : formatUsdFromCents(row.tripPayoutCents)}
              </td>
              <td className="py-1.5 pr-2 text-right tabular-nums">{formatUsdFromCents(row.depositedCents)}</td>
              <td className="py-1.5 pr-2 text-right tabular-nums">{formatUsdFromCents(row.stillToComeCents)}</td>
              <td className="py-1.5">
                <span className={"inline-block rounded-full px-2 py-0.5 text-xs ring-1 " + STATUS_CLASS[row.reconcile.status]}>
                  {STATUS_LABEL[row.reconcile.status]}
                </span>
                <span className="mt-1 block text-xs text-white/65">{row.reconcile.reason}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
