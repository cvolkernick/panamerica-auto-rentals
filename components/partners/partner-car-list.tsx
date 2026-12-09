import Image from "next/image";

import { fleetCarHref, type PublicPartnerCar } from "@/lib/public/partner-cars";

/**
 * Compact list of a partner's cars on /partners/, under the partner's name. Each row is the car's public fleet photo
 * (thumbnail) and the same name the fleet card shows, linking to that car's card on /fleet/ (/fleet/#<slug>).
 * Renders nothing when the partner has no car on the public fleet: no empty heading.
 */
export function PartnerCarList({ cars }: { cars: readonly PublicPartnerCar[] }) {
  if (cars.length === 0) return null;
  return (
    <div className="mt-5" data-partner-cars="">
      <p className="font-heading text-[0.7rem] tracking-[0.22em] text-white/50 uppercase">
        Vehicles
      </p>
      <ul className="mt-2 grid gap-2 sm:grid-cols-2">
        {cars.map((car) => (
          <li key={car.slug}>
            <a
              href={fleetCarHref(car.slug)}
              data-partner-car={car.slug}
              className="flex items-center gap-3 rounded-lg bg-navy p-2 pr-3 ring-1 ring-white/10 transition-colors hover:ring-gold/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold"
            >
              <span className="relative block h-12 w-16 shrink-0 overflow-hidden rounded-md bg-navy-mid">
                <Image
                  src={car.photo}
                  alt=""
                  fill
                  sizes="4rem"
                  className="object-cover"
                />
              </span>
              <span className="font-heading text-sm tracking-[0.08em] text-white/85 uppercase hover:text-gold">
                {car.name}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
