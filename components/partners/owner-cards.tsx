"use client";

import { useEffect } from "react";

import { publicFleetCarsBySlug } from "@/lib/public/partner-cars";
import { fleetPartners, planAccentBar, planAccentBorder } from "@/lib/site";

import { PartnerCarList } from "./partner-car-list";
import { cn } from "@/lib/utils";

import { usePartnerOwnersState } from "./use-partner-owners";

type StaticOwnerEntry = Extract<(typeof fleetPartners)[number], { ownerKey: string }>;

/**
 * One card per current owner on /partners/, from GET /api/public/partners (Chris 2026-12-09 3:59 AM ET: no fixed owner
 * cards). The card id is the owner's public slug, the target of the Marketplace "Listed by" link. An owner whose account
 * used to have a static entry (Mike, Vivek) keeps that entry's accent, vehicles, note and links on their dynamic card.
 * Nothing renders until the list loads, and nothing renders if it fails.
 *
 * An owner with no active public car is hidden while the car lookup is known to have succeeded (carsLookup "ok").
 *
 * Under the name, the owner's cars that are on the public fleet (owner.cars from the same endpoint: fleet slugs of
 * active cars that /fleet/ shows), each linking to its card on /fleet/. The old hand-written vehicles list on the
 * static owner entries is no longer shown here, so a car hidden from /fleet never appears under an owner.
 */
export function DynamicOwnerCards() {
  const state = usePartnerOwnersState();
  // Chris 2026-12-09 7:16 AM ET: hide an owner card with no active public cars (Mike today); it comes back on its own
  // once the owner has one. Only when the car lookup succeeded: if it failed, an empty list does not mean "no cars",
  // so every current owner is shown, without a car list.
  const owners = (state?.owners ?? []).filter(
    (owner) => state?.carsLookup !== "ok" || publicFleetCarsBySlug(owner.cars ?? []).length > 0,
  );
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (hash && (state?.owners ?? []).some((owner) => owner.slug === hash))
      document.getElementById(hash)?.scrollIntoView();
  }, [state]);
  return (
    <>
      {owners.map((owner) => {
        const entry = fleetPartners.find(
          (partner): partner is StaticOwnerEntry =>
            "ownerKey" in partner && partner.ownerKey === owner.partner,
        );
        const accent = entry?.accent ?? "gold";
        return (
          <li key={owner.slug}>
            <article
              id={owner.slug}
              className={cn(
                "rounded-xl border-l-4 bg-navy-mid p-6 ring-1 ring-white/10 sm:p-8",
                planAccentBorder[accent],
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "mb-4 block h-1 w-12 rounded-full",
                  planAccentBar[accent],
                )}
              />
              <p className="font-heading text-[0.7rem] tracking-[0.22em] text-white/50 uppercase">
                Fleet partner
              </p>
              <h2
                className="mt-2 text-2xl font-bold text-white"
                data-owner-name=""
              >
                {owner.name}
              </h2>
              {entry?.note ? (
                <p className="mt-4 text-base leading-relaxed text-white/75">
                  {entry.note}
                </p>
              ) : null}
              <PartnerCarList cars={publicFleetCarsBySlug(owner.cars ?? [])} />
              {entry && (entry.links.length > 0 || entry.profileStatus === "coming") ? (
                <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
                  {entry.links.map((link) => (
                    <span
                      key={link.label}
                      className="font-heading text-sm tracking-[0.16em] text-white/70 uppercase"
                    >
                      {link.label}
                    </span>
                  ))}
                  {entry.profileStatus === "coming" ? (
                    <span className="font-heading text-sm tracking-[0.16em] text-white/45 uppercase">
                      Profile coming
                    </span>
                  ) : null}
                </div>
              ) : null}
            </article>
          </li>
        );
      })}
    </>
  );
}
