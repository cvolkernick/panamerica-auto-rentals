"use client";

import { useEffect, useState } from "react";

import type { PartnerOwner } from "@/lib/public/partner-owners";

let cached: Promise<PartnerOwner[]> | null = null;

/** One fetch per page load, shared by every card. Any failure reads as "no live names": cards keep their fallback. */
function loadPartnerOwners(): Promise<PartnerOwner[]> {
  if (!cached) {
    cached = fetch("/api/public/partners", {
      headers: { accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) return [];
        const body = (await response.json()) as { owners?: PartnerOwner[] };
        return Array.isArray(body.owners) ? body.owners : [];
      })
      .catch(() => []);
  }
  return cached;
}

/** The live public names for the Partners page, or null until they load (or if they never do). */
export function usePartnerOwners(): PartnerOwner[] | null {
  const [owners, setOwners] = useState<PartnerOwner[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadPartnerOwners().then((list) => {
      if (!cancelled) setOwners(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return owners;
}
