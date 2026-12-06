import type { Metadata } from "next";

import { OwnerAccount } from "../owner-portal";

/** Classic owner tools (W-9, purchase price, VIN, statement history) in the v1 shell. */
export const metadata: Metadata = {
  title: "Owner account",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function Page() {
  return <OwnerAccount />;
}
