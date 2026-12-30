"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { AdminNav } from "@/components/portal/admin-nav";
import { AdminMaintenanceApprovalQueue } from "@/components/portal/maintenance/admin-approval-queue";
import { MaintenanceFleet } from "@/components/portal/maintenance/maintenance-fleet";
import { PortalLogin, PortalNotice, PortalShell } from "@/components/portal/ui";
import { PortalRoleSwitcher } from "@/components/portal/role-switcher";
import { sessionRoleFlags } from "@/lib/portal/destinations";
import { todayEastern } from "@/lib/portal/ledger";
import type { SessionJson } from "@/lib/portal/types";

type Gate = { kind: "loading" } | { kind: "signed-out" } | { kind: "forbidden"; email?: string } | { kind: "not-admin" } | { kind: "error" } | { kind: "ready"; session: SessionJson };

export function MaintenanceAdmin() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401 || !session.data) return setGate({ kind: "signed-out" });
      if (!session.ok) return setGate({ kind: "error" });
      if (!session.data.owner.isAdmin) return setGate({ kind: "not-admin" });
      setGate({ kind: "ready", session: session.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [reload]);

  if (gate.kind === "signed-out") return <PortalLogin onSuccess={() => setReload((value) => value + 1)} />;
  if (gate.kind === "loading" || gate.kind === "error") {
    return (
      <PortalShell eyebrow="Admin" title="Maintenance">
        <PortalNotice>{gate.kind === "loading" ? "Loading." : "Could not load maintenance. Refresh and try again."}</PortalNotice>
      </PortalShell>
    );
  }
  if (gate.kind === "not-admin" || gate.kind === "forbidden") {
    return (
      <PortalShell eyebrow="403" title="This login is not an admin">
        <p className="mt-4 text-base text-white/70">Maintenance for the whole fleet is an admin page.</p>
      </PortalShell>
    );
  }

  return (
    <PortalShell
      eyebrow="Admin"
      title="Maintenance"
      lede="Open work across the fleet. Do-not-rent cars stay at the top."
      switcher={<PortalRoleSwitcher roles={sessionRoleFlags(gate.session)} current="admin" />}
      actions={
        <>
          <AdminNav current="maintenance" onLogout={() => setReload((value) => value + 1)} />
        </>
      }
    >
      <AdminMaintenanceApprovalQueue />
      <MaintenanceFleet today={todayEastern()} />
    </PortalShell>
  );
}
