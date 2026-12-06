import type { Metadata } from "next";

import { OwnerVehicle } from "./owner-vehicle";

/** Owner portal v1 (Chris's mockup layout). noindex; reached from the owner portal sidebar. */
export const metadata: Metadata = {
  title: "Vehicle detail",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function Page() {
  return <OwnerVehicle />;
}
