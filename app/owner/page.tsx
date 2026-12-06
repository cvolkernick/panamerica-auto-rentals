import type { Metadata } from "next";

import { OwnerOverview } from "./overview/owner-overview";

/** Go-live owner home: the Overview in the full-screen sidebar shell (Chris decision 1). */
export const metadata: Metadata = {
  title: "Owner overview",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function OwnerPage() {
  return <OwnerOverview />;
}
