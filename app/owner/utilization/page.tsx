import type { Metadata } from "next";

import { OwnerUtilization } from "./owner-utilization";

/** Owner portal v1 (Chris's mockup layout). noindex; reached from the owner portal sidebar. */
export const metadata: Metadata = {
  title: "Owner utilization",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function Page() {
  return <OwnerUtilization />;
}
