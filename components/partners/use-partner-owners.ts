"use client";

import { useEffect, useState } from "react";

import { isFleetSlug } from "@/lib/public/partner-cars";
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
        if (!Array.isArray(body.owners)) return [];
        // Older responses (or a failed car lookup) have no cars: treat them as no cars.
        return body.owners.map((owner) => ({
          ...owner,
          cars: Array.isArray(owner.cars) ? owner.cars.filter(isFleetSlug) : [],
        }));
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
