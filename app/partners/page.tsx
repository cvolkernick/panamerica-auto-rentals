import type { Metadata } from "next";
import Link from "next/link";

import { Fragment } from "react";

import { DynamicOwnerCards } from "@/components/partners/owner-cards";
import { PartnerCarList } from "@/components/partners/partner-car-list";
import { Button } from "@/components/ui/button";
import { SITE_NAME, socialMetadata } from "@/lib/seo";
import {
  publicFleetCarsForBrand,
  publicFleetCarsForLabels,
  type PublicPartnerCar,
} from "@/lib/public/partner-cars";
import { fleetPartners, planAccentBar, planAccentBorder } from "@/lib/site";
import { cn } from "@/lib/utils";

const description =
  "Curated fleet partners of Panamerica Auto, LLC — hosts and operators we work with. No scraped listings, ratings, or invented vehicles.";

export const metadata: Metadata = {
  title: "Fleet partners",
  description,
  ...socialMetadata({
    title: `Fleet partners · ${SITE_NAME}`,
    description,
    path: "/partners",
  }),
};

/**
 * Cars for a static Partners entry (SafeWheels, AtlasGO), from the public fleet catalog with the /fleet/ visibility
 * rule. A brand the fleet page labels on its cards (SafeWheels) gets every public fleet car with that brand. Otherwise
 * the entry's existing "Vehicles" labels (AtlasGO: the two Kias) are matched to public fleet cars. Nothing extra when
 * none match.
 */
function staticPartnerCars(partner: (typeof fleetPartners)[number]): PublicPartnerCar[] {
  if ("brand" in partner && partner.brand) {
    const byBrand = publicFleetCarsForBrand(partner.brand.replace(/\s+Rentals$/i, ""));
    if (byBrand.length > 0) return byBrand;
  }
  return publicFleetCarsForLabels(partner.vehicles);
}

export default function PartnersPage() {
  return (
    <div className="mx-auto max-w-3xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">
        Fleet partners
      </p>
      <h1 className="mt-3 text-4xl font-bold text-white sm:text-5xl">
        People we work with
      </h1>
      <ul className="mt-10 grid gap-6">
        {fleetPartners.map((partner, index) => {
          // Owner accounts (Mike, Vivek) are no longer fixed cards: they come from the dynamic owner list below.
          if ("ownerKey" in partner) return null;
          const firstStatic =
            fleetPartners.findIndex((p) => !("ownerKey" in p)) === index;
          const cardClass = cn(
            "rounded-xl border-l-4 bg-navy-mid p-6 ring-1 ring-white/10 sm:p-8",
            planAccentBorder[partner.accent],
          );
          const body = (
            <>
              <span
                aria-hidden
                className={cn(
                  "mb-4 block h-1 w-12 rounded-full",
                  planAccentBar[partner.accent],
                )}
              />
              <p className="font-heading text-[0.7rem] tracking-[0.22em] text-white/50 uppercase">
                Fleet partner
                {"brand" in partner && partner.brand
                  ? ` · ${partner.brand}`
                  : null}
              </p>
              <h2 className="mt-2 text-2xl font-bold text-white">
                {partner.name}
                {"shortName" in partner && partner.shortName
                  ? ` (${partner.shortName})`
                  : null}
              </h2>
              {partner.note ? (
                <p className="mt-4 text-base leading-relaxed text-white/75">
                  {partner.note}
                </p>
              ) : null}
              <PartnerCarList cars={staticPartnerCars(partner)} />
              <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
                {partner.links.map((link) =>
                  "href" in link ? (
                    <a
                      key={link.href}
                      href={link.href}
                      rel="noopener noreferrer"
                      className="font-heading text-sm tracking-[0.16em] text-gold uppercase hover:text-white"
                    >
                      {link.label}
                    </a>
                  ) : (
                    <span
                      key={link.label}
                      className="font-heading text-sm tracking-[0.16em] text-white/70 uppercase"
                    >
                      {link.label}
                    </span>
                  ),
                )}
                {partner.profileStatus === "coming" ? (
                  <span className="font-heading text-sm tracking-[0.16em] text-white/45 uppercase">
                    Profile coming
                  </span>
                ) : null}
              </div>
            </>
          );
          return (
            <Fragment key={partner.slug}>
              {firstStatic ? <DynamicOwnerCards /> : null}
              <li>
                <article className={cardClass}>{body}</article>
              </li>
            </Fragment>
          );
        })}
      </ul>

      <div className="mt-10 rounded-xl bg-navy-mid p-6 ring-1 ring-white/10 sm:flex sm:items-center sm:justify-between sm:p-8">
        <p className="max-w-xl text-base leading-relaxed text-white/80">
          Join our fleet! Learn more about our{" "}
          <Link href="/services" className="text-gold hover:underline">
            services
          </Link>{" "}
          and how to work with us.
        </p>
        <Button
          asChild
          className="mt-4 h-11 bg-gold px-5 font-heading tracking-[0.16em] text-navy uppercase hover:bg-gold/90 sm:mt-0"
        >
          <Link href="/management">Fleet Management</Link>
        </Button>
      </div>
    </div>
  );
}
