import type { Metadata } from "next";

import { ReconciliationAdmin } from "./reconciliation-admin";

export const metadata: Metadata = {
  title: "Wheelbase reconciliation",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function ReconciliationPage() {
  return <ReconciliationAdmin />;
}
