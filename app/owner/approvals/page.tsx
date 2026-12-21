import type { Metadata } from "next";

import { OwnerApprovals } from "./owner-approvals";

export const metadata: Metadata = {
  title: "Maintenance approvals · Owner portal · Panamerica Auto Rentals",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function OwnerApprovalsPage() {
  return <OwnerApprovals />;
}
