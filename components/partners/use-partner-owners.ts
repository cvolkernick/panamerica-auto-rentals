"use client";

import { useEffect, useState } from "react";

import { isFleetSlug } from "@/lib/public/partner-cars";
import type { CarsLookup, PartnerOwner } from "@/lib/public/partner-owners";

export type PartnerOwnersState = {
  owners: PartnerOwner[];
  /**
   * "ok": each owner's cars list is known, so an owner with no public cars can be hidden. "failed": the car lookup (or
   * the whole request) failed, or the response predates the flag, so an empty list does not mean "no public cars".
   */
  carsLookup: CarsLookup;
};

const FAILED: PartnerOwnersState = { owners: [], carsLookup: "failed" };

let cached: Promise<PartnerOwnersState> | null = null;

/** One fetch per page load, shared by every card. Any failure reads as "no live names": cards keep their fallback. */
function loadPartnerOwners(): Promise<PartnerOwnersState> {
  if (!cached) {
    cached = fetch("/api/public/partners", {
      headers: { accept: "application/json" },
    })
      .then(async (response): Promise<PartnerOwnersState> => {
        if (!response.ok) return FAILED;
        const body = (await response.json()) as { owners?: PartnerOwner[]; carsLookup?: unknown };
        if (!Array.isArray(body.owners)) return FAILED;
        const owners = body.owners.map((owner) => ({
          ...owner,
          cars: Array.isArray(owner.cars) ? owner.cars.filter(isFleetSlug) : [],
        }));
        return { owners, carsLookup: body.carsLookup === "ok" ? "ok" : "failed" };
      })
      .catch(() => FAILED);
  }
  return cached;
}

/** The live public names for the Partners page, or null until they load (or if they never do). */
export function usePartnerOwners(): PartnerOwner[] | null {
  const state = usePartnerOwnersState();
  return state ? state.owners : null;
}

/** Owners plus whether their car lists are known. Null until the request settles. */
export function usePartnerOwnersState(): PartnerOwnersState | null {
  const [state, setState] = useState<PartnerOwnersState | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadPartnerOwners().then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}
