import type { Metadata } from "next";

import { OwnerOverview } from "./owner-overview";

/** New owner overview (Chris's mockup layout). Unlinked and noindex until the go-live slice. */
export const metadata: Metadata = {
  title: "Owner overview",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function OwnerOverviewPage() {
  return <OwnerOverview />;
}
