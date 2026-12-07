import type { Metadata } from "next";

import { MarketplaceList } from "@/components/marketplace/marketplace-list";
import { MARKETPLACE_INTRO } from "@/lib/portal/sale-listing-ui";
import { SITE_NAME, socialMetadata } from "@/lib/seo";

// Live and indexable: in the sitemap, nav and footer. The feed answers 404 unless MARKETPLACE_PUBLIC=1 (kill switch).
// The description names the owner as the advertiser, never Panamerica, and has no inventory phrasing.
const description = "Cars their owners are advertising, listed by the owner.";

export const metadata: Metadata = {
  title: "Marketplace",
  description,
  ...socialMetadata({
    title: `Marketplace · ${SITE_NAME}`,
    description,
    path: "/marketplace",
  }),
};

export default function MarketplacePage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">Owner listings</p>
      <h1 className="mt-3 text-4xl font-bold text-white sm:text-5xl">Marketplace</h1>
      <div className="mt-6 max-w-3xl rounded-xl bg-navy-mid p-5 ring-1 ring-white/10" data-marketplace-please-note="">
        <p className="font-heading text-xs tracking-[0.22em] text-white/60 uppercase">Please note</p>
        <p className="mt-2 text-sm leading-relaxed text-white/75">{MARKETPLACE_INTRO}</p>
      </div>
      <MarketplaceList />
    </div>
  );
}
