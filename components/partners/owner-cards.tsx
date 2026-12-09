"use client";

import { planAccentBar, planAccentBorder } from "@/lib/site";
import { cn } from "@/lib/utils";

import { usePartnerOwners } from "./use-partner-owners";

/**
 * Cards on /partners/ for every current owner who is not one of the static owner entries: the same card shell as the
 * others, with the owner's public display name. Nothing renders until the list loads, and nothing renders if it fails.
 */
export function OtherOwnerCards() {
  const owners = usePartnerOwners();
  const others = (owners ?? []).filter((owner) => owner.partner === null);
  return (
    <>
      {others.map((owner) => (
        <li key={owner.slug}>
          <article
            id={owner.slug}
            className={cn(
              "rounded-xl border-l-4 bg-navy-mid p-6 ring-1 ring-white/10 sm:p-8",
              planAccentBorder.gold,
            )}
          >
            <span
              aria-hidden
              className={cn(
                "mb-4 block h-1 w-12 rounded-full",
                planAccentBar.gold,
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
          </article>
        </li>
      ))}
    </>
  );
}
