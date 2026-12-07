"use client";

import { isBlockedListedBy } from "@/lib/partners-blocklist";
import { MARKETPLACE_EMPTY } from "@/lib/portal/sale-listing-ui";

import { ListingCard } from "./listing-card";
import { useMarketplace } from "./use-marketplace";

export function MarketplaceList() {
  const state = useMarketplace();
  if (state.status === "loading") {
    return (
      <p className="mt-10 text-base text-white/60" role="status">
        Loading listings.
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <p className="mt-10 text-base text-white/70" role="status">
        The listings could not be loaded right now. Try again later.
      </p>
    );
  }
  const listings = state.listings.filter((listing) => !isBlockedListedBy(listing.listedBy));
  if (listings.length === 0) {
    return (
      <p className="mt-10 text-base text-white/70" role="status" data-marketplace-empty="">
        {MARKETPLACE_EMPTY}
      </p>
    );
  }
  return (
    <ul className="mt-10 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {listings.map((listing) => (
        <li key={listing.ref}>
          <ListingCard listing={listing} />
        </li>
      ))}
    </ul>
  );
}
