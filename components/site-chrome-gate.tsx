"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

import { isOwnerAppPath } from "@/lib/portal/owner-app-paths";

/** Leaves the public header/footer off the full-screen owner portal pages. */
export function SiteChromeGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return isOwnerAppPath(pathname) ? null : <>{children}</>;
}
