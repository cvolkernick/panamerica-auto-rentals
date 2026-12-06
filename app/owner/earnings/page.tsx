import type { Metadata } from "next";

import { OwnerEarnings } from "./owner-earnings";

/** Owner portal v1 (Chris's mockup layout). noindex; reached from the owner portal sidebar. */
export const metadata: Metadata = {
  title: "Owner earnings",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function Page() {
  return <OwnerEarnings />;
}
