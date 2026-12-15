import type { Metadata } from "next";

import { MaintenanceAdmin } from "./maintenance-admin";

export const metadata: Metadata = {
  title: "Maintenance",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function MaintenanceAdminPage() {
  return <MaintenanceAdmin />;
}
