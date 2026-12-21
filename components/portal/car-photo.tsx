"use client";

import Image from "next/image";
import { useState } from "react";

import { fleetPhotoForCar } from "@/lib/portal/fleet-photo";

/** An uploaded car photo as the portal API returns it on a car (photo field). */
export type UploadedCarPhoto = { url: string } | null | undefined;

type PortalCarPhotoProps = {
  year: number | string;
  make: string;
  model: string;
  /** Larger photo on a dedicated car page; smaller thumbnail on a compact card. */
  size: "card" | "page";
  className?: string;
  /**
   * The car's uploaded photo (FE-155), from the car JSON's photo field. When set it is shown instead of the static
   * fleet-page photo. Missing or null keeps the old behavior: the fleet-page photo matched by year + make + model.
   */
  photo?: UploadedCarPhoto;
};

/**
 * Shows the car's uploaded photo when it has one; otherwise the same public fleet-page photo for a portal car, when
 * year + make + model match a catalog entry. Renders nothing when there is neither.
 */
export function PortalCarPhoto({ year, make, model, size, className, photo: uploaded }: PortalCarPhotoProps) {
  const fleet = fleetPhotoForCar({ year, make, model });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const useUploaded = Boolean(uploaded?.url) && failedUrl !== uploaded?.url;
  const photo = useUploaded && uploaded
    ? { slug: "uploaded", photo: uploaded.url, photoAlt: `${year} ${make} ${model}` }
    : fleet;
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
      {...(useUploaded ? { "data-uploaded-photo": "" } : {})}
    >
      <Image
        src={photo.photo}
        alt={photo.photoAlt}
        fill
        sizes={size === "page" ? "(min-width: 1024px) 50vw, 100vw" : "(min-width: 1024px) 40vw, 100vw"}
        className="object-cover"
        unoptimized={useUploaded ? true : undefined}
        onError={useUploaded && uploaded ? () => setFailedUrl(uploaded.url) : undefined}
      />
    </div>
  );
}
