import type { Metadata } from "next";

import { OwnerExpenses } from "./owner-expenses";

/** Owner portal v1 (Chris's mockup layout). noindex; reached from the owner portal sidebar. */
export const metadata: Metadata = {
  title: "Owner expenses",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function Page() {
  return <OwnerExpenses />;
}
