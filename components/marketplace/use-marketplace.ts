"use client";

import { useEffect, useState } from "react";

import type { MarketplaceListing } from "@/lib/public/marketplace";

export type MarketplaceState =
  | { status: "loading" }
  | { status: "ready"; listings: MarketplaceListing[] }
  | { status: "error" };

/**
 * Loads GET /api/public/marketplace. A 404 means the page is not open yet (the MARKETPLACE_PUBLIC flag is off), which
 * reads as an empty Marketplace rather than an error. Nothing is sent; the endpoint takes no parameters.
 */
export function useMarketplace(): MarketplaceState {
  const [state, setState] = useState<MarketplaceState>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/public/marketplace", { headers: { accept: "application/json" } });
        if (cancelled) return;
        if (response.status === 404) {
          setState({ status: "ready", listings: [] });
          return;
        }
        if (!response.ok) {
          setState({ status: "error" });
          return;
        }
        const body = (await response.json()) as { listings?: MarketplaceListing[] };
        if (!cancelled) setState({ status: "ready", listings: Array.isArray(body.listings) ? body.listings : [] });
      } catch {
        if (!cancelled) setState({ status: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}
