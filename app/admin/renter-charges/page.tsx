import type { Metadata } from "next";

import { RenterChargesAdmin } from "./renter-charges-admin";

export const metadata: Metadata = {
  title: "Renter charges",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function RenterChargesPage() {
  return <RenterChargesAdmin />;
}
