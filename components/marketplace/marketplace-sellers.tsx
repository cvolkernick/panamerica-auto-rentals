"use client";

import Link from "next/link";

import { planAccentBar, planAccentBorder } from "@/lib/site";
import { cn } from "@/lib/utils";

import { usePartnerOwners } from "@/components/partners/use-partner-owners";

/**
 * Cards on /partners/ for owners who are NOT on the page today but have a live Marketplace listing, so the listing's
 * "Listed by <name>" link lands on a real anchor (id = public slug). The endpoint returns them only while the
 * Marketplace is open and only while the listing is live; when it is closed or empty this renders nothing.
 */
export function MarketplaceSellerCards() {
  const owners = usePartnerOwners();
  const sellers = (owners ?? []).filter((owner) => owner.partner === null);
  return (
    <>
      {sellers.map((owner) => (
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
              Marketplace owner
            </p>
            <h2
              className="mt-2 text-2xl font-bold text-white"
              data-owner-name=""
            >
              {owner.name}
            </h2>
            <p className="mt-4 text-base leading-relaxed text-white/75">
              Has a car listed on the Marketplace.
            </p>
            <div className="mt-6">
              <Link
                href="/marketplace/"
                className="font-heading text-sm tracking-[0.16em] text-gold uppercase hover:text-white"
              >
                View the Marketplace
              </Link>
            </div>
          </article>
        </li>
      ))}
    </>
  );
}
