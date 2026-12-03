"use client";

import Image from "next/image";

import { fleetPhotoForCar } from "@/lib/portal/fleet-photo";

type PortalCarPhotoProps = {
  year: number | string;
  make: string;
  model: string;
  /** Larger photo on a dedicated car page; smaller thumbnail on a compact card. */
  size: "card" | "page";
  className?: string;
};

/**
 * Shows the same public fleet-page photo for a portal car, when year + make +
 * model match a catalog entry. Renders nothing when there is no match.
 */
export function PortalCarPhoto({ year, make, model, size, className }: PortalCarPhotoProps) {
  const photo = fleetPhotoForCar({ year, make, model });
  if (!photo) return null;

  const frame =
    size === "page"
      ? "relative aspect-[4/3] w-full overflow-hidden bg-navy"
      : "relative aspect-[16/9] w-full overflow-hidden bg-navy";

  return (
    <div
      className={className ? `${frame} ${className}` : frame}
      data-fleet-photo=""
      data-fleet-photo-size={size}
      data-fleet-slug={photo.slug}
    >
      <Image
        src={photo.photo}
        alt={photo.photoAlt}
        fill
        sizes={size === "page" ? "(min-width: 1024px) 50vw, 100vw" : "(min-width: 1024px) 40vw, 100vw"}
        className="object-cover"
      />
    </div>
  );
}
