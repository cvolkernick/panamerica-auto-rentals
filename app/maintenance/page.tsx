import type { Metadata } from "next";

import { MaintenanceLinkDispatcher } from "./maintenance-link-dispatcher";

export const metadata: Metadata = {
  title: "Maintenance item",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function MaintenanceLinkPage() {
  return <MaintenanceLinkDispatcher />;
}
