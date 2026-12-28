"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { OwnerAppShell } from "@/components/portal/owner-app-shell";
import { OwnerMaintenanceApprovals } from "@/components/portal/owner-maintenance-approvals";
import { PortalRoleSwitcher } from "@/components/portal/role-switcher";
import { PortalLogin, PortalLogout, PortalNotice, PortalShell } from "@/components/portal/ui";
import { sessionRoleFlags } from "@/lib/portal/destinations";
import type { SessionJson } from "@/lib/portal/types";

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "error" }
  | { kind: "ready"; session: SessionJson };

export function OwnerApprovals() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401 || !session.data) return setGate({ kind: "signed-out" });
      if (!session.ok) return setGate({ kind: "error" });
      setGate({ kind: "ready", session: session.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [reload]);

  if (gate.kind === "signed-out") {
    return <PortalLogin onSuccess={() => setReload((v) => v + 1)} />;
  }
  if (gate.kind === "loading" || gate.kind === "error") {
    return (
      <PortalShell eyebrow="Owner portal" title="Approvals">
        <PortalNotice>
          {gate.kind === "loading" ? "Loading." : "Could not load approvals. Refresh and try again."}
        </PortalNotice>
      </PortalShell>
    );
  }

  const footer = (
    <div className="flex flex-wrap items-center gap-2">
      <PortalRoleSwitcher roles={sessionRoleFlags(gate.session)} current="owner" />
      <PortalLogout onDone={() => setReload((v) => v + 1)} />
    </div>
  );

  return (
    <OwnerAppShell
      active="approvals"
      title="Approvals"
      ownerName={gate.session.viewAs?.name || gate.session.owner.name}
      footer={footer}
    >
      <OwnerMaintenanceApprovals />
    </OwnerAppShell>
  );
}
