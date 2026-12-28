"use client";

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import { portalRequest } from "@/components/portal/api";
import { OwnerAppShell, OwnerMonthPicker, type OwnerSection } from "@/components/portal/owner-app-shell";
import { PortalRoleSwitcher } from "@/components/portal/role-switcher";
import { PortalForbidden, PortalLogout, PortalNotice } from "@/components/portal/ui";
import { sessionRoleFlags } from "@/lib/portal/destinations";
import { carFromQuery, monthFromQuery } from "@/lib/portal/owner-app-paths";
import { currentSignInHref } from "@/lib/portal/sign-in-next";
import type { SessionJson } from "@/lib/portal/types";

type MonthModel = { month: string; months: string[] };

export type OwnerQuery = { month: string | null; car: number | null };

type Gate<T> =
  | { kind: "loading" }
  | { kind: "forbidden"; email?: string }
  | { kind: "error" }
  | { kind: "not-found"; session: SessionJson }
  | { kind: "ready"; session: SessionJson; data: T };

function parseQuery(search: string): OwnerQuery {
  const params = new URLSearchParams(search);
  return { month: monthFromQuery(params.get("month")), car: carFromQuery(params.get("car")) };
}

const noSubscribe = () => () => undefined;

function writeQuery(query: OwnerQuery) {
  const params = new URLSearchParams(window.location.search);
  if (query.month) params.set("month", query.month);
  else params.delete("month");
  if (query.car) params.set("car", String(query.car));
  const search = params.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${search ? `?${search}` : ""}`);
}

/**
 * Session gate + month-aware fetch shared by the five owner portal pages. Signed out navigates
 * to /sign-in/?next=... (middleware usually gets there first). A non-owner account sees the
 * forbidden notice, and a 404 from the API (another owner's car, a missing car) the page's
 * not-found state. The month lives in ?month= so it carries across pages.
 */
export function OwnerPortalPage<T extends MonthModel>({
  section,
  title,
  crumbs,
  endpoint,
  render,
  notFound,
}: {
  section: OwnerSection;
  title: string;
  crumbs?: (data: T | null) => string[];
  endpoint: (query: OwnerQuery) => string | null;
  render: (data: T, query: OwnerQuery) => ReactNode;
  notFound?: ReactNode;
}) {
  const [gate, setGate] = useState<Gate<T>>({ kind: "loading" });
  const [monthOverride, setMonthOverride] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // The URL query is only known in the browser (static export); null during prerender.
  const search = useSyncExternalStore(noSubscribe, () => window.location.search, () => null);
  const query = useMemo<OwnerQuery | null>(() => {
    if (search === null) return null;
    const parsed = parseQuery(search);
    return monthOverride ? { ...parsed, month: monthOverride } : parsed;
  }, [search, monthOverride]);

  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.network) return setGate({ kind: "error" });
      if (session.status === 401) {
        window.location.replace(currentSignInHref());
        return;
      }
      if (session.status === 403) return setGate({ kind: "forbidden", email: session.error?.email });
      if (!session.ok || !session.data) return setGate({ kind: "error" });
      const path = endpoint(query);
      if (!path) return setGate({ kind: "not-found", session: session.data });
      const result = await portalRequest<T>(path);
      if (cancelled) return;
      if (result.status === 401) {
        window.location.replace(currentSignInHref());
        return;
      }
      if (result.status === 403) return setGate({ kind: "forbidden", email: session.data.email });
      if (result.status === 404) return setGate({ kind: "not-found", session: session.data });
      if (!result.ok || !result.data) return setGate({ kind: "error" });
      setGate({ kind: "ready", session: session.data, data: result.data });
    })();
    return () => {
      cancelled = true;
    };
    // endpoint is a module-level function per page; refetch only when the query or session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, reloadToken]);

  const changeMonth = (month: string) => {
    writeQuery({ month, car: query?.car ?? null });
    setMonthOverride(month);
  };

  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;

  const session = gate.kind === "ready" || gate.kind === "not-found" ? gate.session : null;
  const ownerName = session ? session.viewAs?.name || session.owner.name || session.email : "Owner";
  const data = gate.kind === "ready" ? gate.data : null;
  const month = data?.month ?? query?.month ?? null;
  const logout = session ? (
    <div className="flex flex-col gap-3">
      <PortalRoleSwitcher roles={sessionRoleFlags(session)} current="owner" />
      <PortalLogout onDone={() => setReloadToken((value) => value + 1)} />
    </div>
  ) : undefined;

  return (
    <OwnerAppShell
      active={section}
      title={title}
      ownerName={ownerName}
      month={month}
      crumbs={crumbs ? crumbs(data) : []}
      toolbar={data ? <OwnerMonthPicker month={data.month} months={data.months} onChange={changeMonth} /> : null}
      footer={logout}
    >
      {gate.kind === "ready" && query ? (
        render(gate.data, { month: gate.data.month, car: query.car })
      ) : gate.kind === "not-found" ? (
        <div className="mt-6">{notFound ?? <PortalNotice>Not found.</PortalNotice>}</div>
      ) : (
        <div className="mt-6">
          <PortalNotice>{gate.kind === "error" ? "Could not load this page. Refresh and try again." : "Loading."}</PortalNotice>
        </div>
      )}
    </OwnerAppShell>
  );
}
