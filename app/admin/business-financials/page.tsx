import type { Metadata } from "next";

import { BusinessFinancialsAdmin } from "./business-financials-admin";

export const metadata: Metadata = {
  title: "Business financials",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function BusinessFinancialsPage() {
  return <BusinessFinancialsAdmin />;
}
