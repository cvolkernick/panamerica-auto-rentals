"use client";

import { useEffect } from "react";

import { fleetPartners, planAccentBar, planAccentBorder } from "@/lib/site";
import { cn } from "@/lib/utils";

import { usePartnerOwners } from "./use-partner-owners";

type StaticOwnerEntry = Extract<(typeof fleetPartners)[number], { ownerKey: string }>;

/**
 * One card per current owner on /partners/, from GET /api/public/partners (Chris 2026-12-09 3:59 AM ET: no fixed owner
 * cards). The card id is the owner's public slug, the target of the Marketplace "Listed by" link. An owner whose account
 * used to have a static entry (Mike, Vivek) keeps that entry's accent, vehicles, note and links on their dynamic card.
 * Nothing renders until the list loads, and nothing renders if it fails.
 */
export function DynamicOwnerCards() {
  const owners = usePartnerOwners();
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (hash && owners?.some((owner) => owner.slug === hash))
      document.getElementById(hash)?.scrollIntoView();
  }, [owners]);
  return (
    <>
      {(owners ?? []).map((owner) => {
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
              {entry && entry.vehicles.length > 0 ? (
                <div className="mt-5">
                  <p className="font-heading text-[0.7rem] tracking-[0.22em] text-white/50 uppercase">
                    Vehicles
                  </p>
                  <ul className="mt-2 flex flex-wrap gap-2">
                    {entry.vehicles.map((vehicle) => (
                      <li
                        key={vehicle}
                        className="rounded-full bg-navy px-3 py-1.5 font-heading text-xs tracking-[0.14em] text-white/80 uppercase ring-1 ring-white/10"
                      >
                        {vehicle}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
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
