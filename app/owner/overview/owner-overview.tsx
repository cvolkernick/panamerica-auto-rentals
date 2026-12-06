"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { OwnerAppShell, OwnerMonthPicker } from "@/components/portal/owner-app-shell";
import { PortalForbidden, PortalLogin, PortalLogout, PortalNotice } from "@/components/portal/ui";
import type { OwnerOverviewJson } from "@/lib/portal/owner-analytics-json";
import type { SessionJson } from "@/lib/portal/types";

import { OwnerOverviewView } from "./overview-view";

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "error" }
  | { kind: "ready"; session: SessionJson; overview: OwnerOverviewJson };

export function OwnerOverview() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [month, setMonth] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.network) return setGate({ kind: "error" });
      if (session.status === 401) return setGate({ kind: "signed-out" });
      if (session.status === 403) return setGate({ kind: "forbidden", email: session.error?.email });
      if (!session.ok || !session.data) return setGate({ kind: "error" });
      const query = month ? `?month=${encodeURIComponent(month)}` : "";
      const overview = await portalRequest<OwnerOverviewJson>(`/api/portal/fleet/overview${query}`);
      if (cancelled) return;
      if (overview.status === 401) return setGate({ kind: "signed-out" });
      if (overview.status === 403) return setGate({ kind: "forbidden", email: session.data.email });
      if (!overview.ok || !overview.data) return setGate({ kind: "error" });
      setGate({ kind: "ready", session: session.data, overview: overview.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [month, reloadToken]);

  if (gate.kind === "signed-out") {
    return <PortalLogin onSuccess={() => setReloadToken((value) => value + 1)} />;
  }
  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;
  if (gate.kind !== "ready") {
    return (
      <OwnerAppShell active="overview" title="Overview" ownerName="Owner">
        <div className="mt-6">
          <PortalNotice>
            {gate.kind === "loading" ? "Loading your overview." : "Could not load your overview. Refresh and try again."}
          </PortalNotice>
        </div>
      </OwnerAppShell>
    );
  }

  const ownerName = gate.session.owner.name || gate.session.email;
  return (
    <OwnerAppShell
      active="overview"
      title="Overview"
      ownerName={ownerName}
      toolbar={<OwnerMonthPicker month={gate.overview.month} months={gate.overview.months} onChange={setMonth} />}
      footer={<PortalLogout onDone={() => setReloadToken((value) => value + 1)} />}
    >
      <OwnerOverviewView data={gate.overview} />
    </OwnerAppShell>
  );
}
