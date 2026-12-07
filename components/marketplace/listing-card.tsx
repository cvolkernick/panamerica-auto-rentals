import Image from "next/image";
import Link from "next/link";

import { fleetPhotoForCar } from "@/lib/portal/fleet-photo";
import { isBlockedListedBy } from "@/lib/partners-blocklist";
import {
  MARKETPLACE_CARD_DISCLAIMER,
  MARKETPLACE_CONTACT_LABEL,
  MARKETPLACE_TERMS_LINE,
} from "@/lib/portal/sale-listing-ui";

export type ListingCardData = {
  ref: string;
  year: number | string;
  make: string;
  model: string;
  askLabel: string;
  state: "ok" | "pending" | "hidden";
  /** The owner's partner entry: short name and the /partners/#slug link. null only in the owner's own preview. */
  listedBy: { name: string; href: string } | null;
};

const contactClass =
  "inline-flex h-11 items-center justify-center rounded-md bg-red px-6 font-heading text-sm tracking-[0.18em] text-white uppercase hover:bg-red/90";
const contactDisabledClass =
  "inline-flex h-11 items-center justify-center rounded-md bg-white/10 px-6 font-heading text-sm tracking-[0.18em] text-white/50 uppercase";

/**
 * One Marketplace card. The public page and the owner's "this is how your card will look" preview render this same
 * component, so they cannot drift apart. Cards only: no detail page. The photo is the fleet catalog photo for the
 * same year, make and model, or a plain placeholder. The label names the owner's partner entry; the disclaimer says
 * Panamerica is not the advertiser or the seller. No phone, no plate, no VIN, no owner contact: nothing here can be one.
 */
export function ListingCard({ listing, preview = false }: { listing: ListingCardData; preview?: boolean }) {
  if (isBlockedListedBy(listing.listedBy)) return null;
  const photo = fleetPhotoForCar({ year: listing.year, make: listing.make, model: listing.model });
  const pending = listing.state === "pending";
  return (
    <article
      data-marketplace-card=""
      data-listing-ref={listing.ref}
      className="flex h-full flex-col overflow-hidden rounded-xl bg-navy-mid ring-1 ring-white/10"
    >
      <div className="relative aspect-[16/9] w-full overflow-hidden bg-navy" data-card-photo={photo ? "catalog" : "placeholder"}>
        {photo ? (
          <Image
            src={photo.photo}
            alt={photo.photoAlt}
            fill
            sizes="(min-width: 1024px) 24rem, (min-width: 640px) 50vw, 100vw"
            className="object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-navy to-navy-mid">
            <p className="font-heading text-xs tracking-[0.24em] text-white/40 uppercase">Photo coming soon</p>
          </div>
        )}
        {pending ? (
          <span className="absolute top-3 left-3 rounded-full bg-gold px-3 py-1 font-heading text-xs tracking-[0.16em] text-navy uppercase">
            Sale pending
          </span>
        ) : null}
      </div>
      <div className="flex flex-1 flex-col p-5">
        <p className="font-heading text-xs tracking-[0.24em] text-gold">{listing.year}</p>
        <h2 className="mt-1 text-xl font-bold text-white">
          {listing.make} {listing.model}
        </h2>
        <p className="mt-3 text-3xl font-bold text-white tabular-nums">{listing.askLabel}</p>
        <p className="mt-1 text-xs tracking-[0.14em] text-white/55 uppercase">
          Asking · Listed by{" "}
          {listing.listedBy ? (
            <Link href={listing.listedBy.href} className="text-gold underline-offset-4 hover:underline" data-listed-by="">
              {listing.listedBy.name}
            </Link>
          ) : (
            <span data-listed-by="">your partner name</span>
          )}
        </p>
        <p className="mt-4 border-t border-white/10 pt-3 text-xs leading-relaxed text-white/55">{MARKETPLACE_CARD_DISCLAIMER}</p>
        <p className="mt-2 text-xs leading-relaxed text-white/55">{MARKETPLACE_TERMS_LINE}</p>
        <div className="mt-auto pt-5">
          {preview || pending ? (
            <span className={contactDisabledClass} aria-disabled="true" data-contact-owner="disabled">
              {MARKETPLACE_CONTACT_LABEL}
            </span>
          ) : (
            <Link
              href={`/marketplace/inquire/?ref=${encodeURIComponent(listing.ref)}`}
              className={contactClass}
              data-contact-owner="enabled"
            >
              {MARKETPLACE_CONTACT_LABEL}
            </Link>
          )}
          <p className="mt-2 text-[0.7rem] tracking-[0.14em] text-white/40 uppercase">Ref {listing.ref}</p>
        </div>
      </div>
    </article>
  );
}
