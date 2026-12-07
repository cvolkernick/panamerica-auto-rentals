"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";

import { ContactForm } from "@/components/contact-form";
import { isBlockedListedBy } from "@/lib/partners-blocklist";
import { isMarketplaceRef, marketplaceInquirySubject } from "@/lib/public/marketplace";
import { MARKETPLACE_INQUIRY_INTRO } from "@/lib/portal/sale-listing-ui";

import { useMarketplace } from "./use-marketplace";

/**
 * "Contact the owner" for one listing. The ref in the address must match the MK- pattern and is looked up in the public
 * feed; the page never echoes the query text. The form is the site's existing ContactForm (name, email, message): it
 * opens the visitor's mail app to Panamerica with the listing in the subject. No phone field, no call button.
 */
export function InquireView({ email }: { email: string }) {
  const params = useSearchParams();
  const ref = params.get("ref");
  const state = useMarketplace();
  const listing =
    state.status === "ready" && isMarketplaceRef(ref)
      ? (state.listings.find((item) => item.ref === ref && !isBlockedListedBy(item.listedBy)) ?? null)
      : null;

  if (state.status === "loading") {
    return (
      <p className="mt-8 text-base text-white/60" role="status">
        Loading the listing.
      </p>
    );
  }
  if (!listing) {
    return (
      <div className="mt-8" data-inquiry-unavailable="">
        <p className="text-base text-white/75" role="status">
          That listing is not available.
        </p>
        <Link href="/marketplace/" className="mt-4 inline-block text-gold hover:underline">
          Back to the Marketplace
        </Link>
      </div>
    );
  }
  const subject = marketplaceInquirySubject(listing);
  return (
    <div className="mt-6" data-inquiry-form="">
      <p className="max-w-xl text-base leading-relaxed text-white/70">{MARKETPLACE_INQUIRY_INTRO}</p>
      <div className="mt-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10">
        <p className="font-heading text-xs tracking-[0.24em] text-gold">{listing.year}</p>
        <p className="mt-1 text-lg font-bold text-white">
          {listing.make} {listing.model}
        </p>
        <p className="mt-1 text-sm text-white/70">
          Asking {listing.askLabel} · Listed by{" "}
          <Link href={listing.listedBy.href} className="text-gold hover:underline">
            {listing.listedBy.name}
          </Link>{" "}
          · Ref {listing.ref}
        </p>
      </div>
      <div className="mt-8">
        <ContactForm email={email} subject={subject} />
      </div>
    </div>
  );
}
