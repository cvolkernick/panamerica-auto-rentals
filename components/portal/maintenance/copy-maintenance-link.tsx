"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";

import { copyTextToClipboard, maintenanceItemUrl } from "@/lib/portal/maintenance-link";

/**
 * "Copy link" for a maintenance item. Always copies the canonical
 * <origin>/maintenance/?item=<id> link, whichever admin or manager view it is copied from.
 * Only admin and manager views render maintenance rows and details, so owners never see it.
 */
export function CopyMaintenanceLink({ itemId, compact = false }: { itemId: number; compact?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  async function copy(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    const ok = await copyTextToClipboard(maintenanceItemUrl(window.location.origin, itemId));
    setState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2000);
  }

  const label = state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy link";
  const size = compact
    ? "h-8 px-3 text-[0.65rem] tracking-[0.14em]"
    : "h-11 px-5 text-sm tracking-[0.16em]";
  return (
    <button
      type="button"
      onClick={copy}
      data-copy-maintenance-link={itemId}
      aria-label={`Copy link to maintenance item #${itemId}`}
      className={`inline-flex items-center rounded-md border border-white/25 bg-transparent font-heading text-white uppercase hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold ${size}`}
    >
      <span aria-live="polite">{label}</span>
    </button>
  );
}
