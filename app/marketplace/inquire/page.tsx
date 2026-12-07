import type { Metadata } from "next";
import { Suspense } from "react";

import { InquireView } from "@/components/marketplace/inquire-view";
import { getContactEmail } from "@/lib/site";

export const metadata: Metadata = {
  title: "Contact the owner",
  robots: { index: false, follow: false }, // the inquiry page needs a listing in the URL, so it is never a landing page
};

export default function MarketplaceInquirePage() {
  const email = getContactEmail();
  return (
    <div className="mx-auto max-w-3xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">Marketplace</p>
      <h1 className="mt-3 text-4xl font-bold text-white sm:text-5xl">Contact the owner</h1>
      <Suspense
        fallback={
          <p className="mt-8 text-base text-white/60" role="status">
            Loading the listing.
          </p>
        }
      >
        <InquireView email={email} />
      </Suspense>
    </div>
  );
}
