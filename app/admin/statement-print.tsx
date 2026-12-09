"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalForbidden, PortalLogin, PortalNotice, PortalShell } from "@/components/portal/ui";
import { currentSignInHref } from "@/lib/portal/sign-in-next";
import { Button } from "@/components/ui/button";
import { StatementOwnerCosts } from "@/components/portal/my-costs";
import type { OwnerCostsJson } from "@/lib/portal/owner-costs-store";
import type { CarStatementJson, SessionJson } from "@/lib/portal/types";

import { statementPath } from "./car-statement";
import { StatementSheet } from "./statement-sheet";

type State =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "missing" }
  | { kind: "error" }
  | { kind: "ready"; data: CarStatementJson };

/** Owner statement view (FE-81): "standard" is the statement exactly as before; "costs" adds the owner-only section. */
type OwnerStatementView = "standard" | "costs";

function readView(): OwnerStatementView {
  return new URLSearchParams(window.location.search).get("view") === "costs" ? "costs" : "standard";
}

function readQuery(): { carId: number; month: string } | null {
  const params = new URLSearchParams(window.location.search);
  const car = params.get("car") ?? "";
  const month = params.get("month") ?? "";
  if (!/^[1-9]\d{0,9}$/.test(car) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
  return { carId: Number(car), month };
}

export function StatementPrint({ mode }: { mode: "owner" | "admin" }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  const back = mode === "admin" ? "/admin/" : "/owner/";
  const [view, setView] = useState<OwnerStatementView>("standard");
  const [costs, setCosts] = useState<OwnerCostsJson | null | "unavailable">(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const query = readQuery();
      if (!query) {
        if (!cancelled) setState({ kind: "missing" });
        return;
      }
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) {
        if (mode === "owner") {
          window.location.replace(currentSignInHref());
          return;
        }
        return setState({ kind: "signed-out" });
      }
      if (session.status === 403) return setState({ kind: "forbidden", email: session.error?.email });
      if (!session.ok) return setState({ kind: "error" });
      const result = await portalRequest<CarStatementJson>(statementPath(mode, query.carId, query.month));
      if (cancelled) return;
      if (result.status === 403) return setState({ kind: "forbidden", email: session.data?.email });
      if (result.status === 404) return setState({ kind: "missing" });
      if (!result.ok || !result.data) return setState({ kind: "error" });
      setState({ kind: "ready", data: result.data });
      if (mode === "owner") setView(readView());
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, reload]);

  const readyCarId = state.kind === "ready" ? state.data.car.id : null;
  const readyMonth = state.kind === "ready" ? state.data.month : null;
  useEffect(() => {
    if (mode !== "owner" || view !== "costs" || readyCarId === null || readyMonth === null) return;
    let cancelled = false;
    (async () => {
      const result = await portalRequest<OwnerCostsJson | { available: false }>(
        "/api/portal/cars/" + readyCarId + "/my-costs?month=" + readyMonth
      );
      if (cancelled) return;
      setCosts(result.ok && result.data && result.data.available ? result.data : "unavailable");
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, view, readyCarId, readyMonth]);

  function chooseView(next: OwnerStatementView) {
    setView(next);
    const url = new URL(window.location.href);
    if (next === "costs") url.searchParams.set("view", "costs");
    else url.searchParams.delete("view");
    window.history.replaceState(null, "", url.toString());
  }

  if (state.kind === "signed-out") return <PortalLogin onSuccess={() => setReload((value) => value + 1)} />;
  if (state.kind === "forbidden") return <PortalForbidden email={state.email} />;
  if (state.kind !== "ready") {
    const text =
      state.kind === "loading"
        ? "Loading the statement."
        : state.kind === "missing"
          ? "That statement was not found."
          : "Could not load the statement. Refresh and try again.";
    return (
      <PortalShell eyebrow={mode === "admin" ? "Admin" : "Owner"} title="Statement">
        <PortalNotice>{text}</PortalNotice>
      </PortalShell>
    );
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 print:max-w-none print:p-0" data-print-statement>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link href={back} className="font-heading text-xs tracking-[0.16em] text-gold uppercase hover:underline">
          Back
        </Link>
        <Button
          type="button"
          className="h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90"
          onClick={() => window.print()}
        >
          Print or save as PDF
        </Button>
      </div>
      {mode === "owner" ? (
        <div role="radiogroup" aria-label="Statement view" data-statement-view-toggle className="mb-4 flex flex-wrap gap-2 print:hidden">
          {(
            [
              ["standard", "Standard"],
              ["costs", "Including my costs"],
            ] as const
          ).map(([key, text]) => (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={view === key}
              onClick={() => chooseView(key)}
              className={"h-10 rounded-md px-4 font-heading text-xs tracking-[0.14em] uppercase ring-1 " + (view === key ? "bg-gold text-navy ring-gold" : "bg-transparent text-white ring-white/25 hover:bg-white/10")}
            >
              {text}
            </button>
          ))}
        </div>
      ) : null}
      <StatementSheet data={state.data} variant="paper" audience={mode} />
      {mode === "owner" && view === "costs" ? (
        costs && costs !== "unavailable" ? (
          <StatementOwnerCosts
            data={costs}
            monthNetCents={state.data.statement.incomeCents - state.data.statement.expenseCents - state.data.statement.managementFeeCents}
          />
        ) : (
          <p className="mt-6 text-sm text-white/70 print:hidden">
            {costs === "unavailable" ? "Your costs could not be loaded." : "Loading your costs."}
          </p>
        )
      ) : null}
    </div>
  );
}
