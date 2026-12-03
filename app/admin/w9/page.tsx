import type { Metadata } from "next";

import { W9Admin } from "./w9-admin";

export const metadata: Metadata = {
  title: "W-9s",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function W9AdminPage() {
  return <W9Admin />;
}
