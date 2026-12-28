"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";

import { portalRequest } from "@/components/portal/api";
import type { SessionJson } from "@/lib/portal/types";
import {
  currentPreviewOwnerId,
  isOwnerPagePath,
  previewBannerText,
  withPreviewOwnerId,
} from "@/lib/portal/view-as-owner-client";

type PreviewSession = SessionJson & { viewAs?: { ownerId: number; name: string; readOnly: boolean } };

function rewriteLinks(ownerId: string) {
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
    const href = a.getAttribute("href");
    if (!href) continue;
    const next = withPreviewOwnerId(href, ownerId);
    if (next !== href) a.setAttribute("href", next);
  }
}

/**
 * Top banner for the admin "View as owner" preview, mounted once in the root layout so it shows on every
 * /owner/ page (app shell pages and the printable statement). Renders nothing unless the /owner/ URL
 * carries ?ownerId= and the server confirms the session is an admin previewing that owner.
 * Also keeps ownerId on every internal /owner/ link and owner API download link, including links
 * rendered later and Next <Link> client navigations.
 */
export function ViewAsOwnerBanner() {
  const pathname = usePathname();
  const [state, setState] = useState<{ ownerId: string; name: string | null; denied: boolean } | null>(null);

  useEffect(() => {
    if (!isOwnerPagePath(pathname)) {
      setState(null);
      return;
    }
    const ownerId = currentPreviewOwnerId();
    if (!ownerId) {
      setState(null);
      return;
    }
    document.documentElement.setAttribute("data-owner-preview", "1");
    rewriteLinks(ownerId);
    const observer = new MutationObserver(() => rewriteLinks(ownerId));
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["href"] });
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!target) return;
      const href = target.getAttribute("href");
      if (!href) return;
      const next = withPreviewOwnerId(href, ownerId);
      if (next === href) return;
      target.setAttribute("href", next);
      // Next <Link> navigates from its own props, not the DOM href, so do a full navigation with ownerId.
      const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      const newTab = (target.getAttribute("target") ?? "") === "_blank" || target.hasAttribute("download");
      if (event.type === "click" && plain && !newTab && next.startsWith("/owner")) {
        event.preventDefault();
        window.location.assign(next);
      }
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("auxclick", onClick, true);

    let cancelled = false;
    (async () => {
      const session = await portalRequest<PreviewSession>("/api/portal/session");
      if (cancelled) return;
      if (session.ok && session.data?.viewAs) {
        setState({ ownerId, name: session.data.viewAs.name, denied: false });
      } else {
        setState({ ownerId, name: null, denied: true });
      }
    })();
    return () => {
      cancelled = true;
      observer.disconnect();
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("auxclick", onClick, true);
      document.documentElement.removeAttribute("data-owner-preview");
    };
  }, [pathname]);

  if (!state) return null;
  return (
    <div
      role="status"
      data-view-as-banner
      className="sticky top-0 z-[100] flex flex-wrap items-center justify-between gap-3 border-b-2 border-gold bg-gold px-4 py-2 text-navy"
    >
      <p className="font-heading text-sm font-semibold tracking-[0.12em] uppercase">
        {state.denied ? "Owner preview unavailable (admins only, or unknown owner)" : previewBannerText(state.name)}
      </p>
      <a href="/admin/" className="font-heading text-xs font-semibold tracking-[0.14em] uppercase underline underline-offset-4">
        Exit to Admin
      </a>
    </div>
  );
}
