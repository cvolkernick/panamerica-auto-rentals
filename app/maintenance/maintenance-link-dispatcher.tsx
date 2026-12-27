"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalNotice, PortalShell } from "@/components/portal/ui";
import { sessionRoleFlags } from "@/lib/portal/destinations";
import {
  MAINTENANCE_LINK_UNAVAILABLE,
  maintenanceItemIdFromSearch,
  maintenanceLinkDecision,
} from "@/lib/portal/maintenance-link";
import type { SessionJson } from "@/lib/portal/types";

type View = "loading" | "redirecting" | "unavailable" | "error";

/**
 * Canonical maintenance item link target. Reads ?item=, asks GET /api/portal/session who is
 * signed in, and forwards to the admin or manager view. It never calls a maintenance API.
 */
export function MaintenanceLinkDispatcher() {
  const [view, setView] = useState<View>("loading");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const itemId = maintenanceItemIdFromSearch(window.location.search);
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      const decision = maintenanceLinkDecision({
        itemId,
        status: session.status,
        ok: session.ok && Boolean(session.data),
        network: session.network,
        roles: session.data ? sessionRoleFlags(session.data) : null,
      });
      if (decision.kind === "sign-in" || decision.kind === "redirect") {
        setView("redirecting");
        window.location.replace(decision.href);
        return;
      }
      setView(decision.kind);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <PortalShell eyebrow="Maintenance" title="Maintenance item">
      <div data-maintenance-link-state={view}>
        {view === "loading" ? <PortalNotice>Opening the maintenance item.</PortalNotice> : null}
        {view === "redirecting" ? <PortalNotice>Opening the maintenance item.</PortalNotice> : null}
        {view === "unavailable" ? <PortalNotice>{MAINTENANCE_LINK_UNAVAILABLE}</PortalNotice> : null}
        {view === "error" ? (
          <PortalNotice>Could not open this link. Check your connection and refresh.</PortalNotice>
        ) : null}
      </div>
    </PortalShell>
  );
}
