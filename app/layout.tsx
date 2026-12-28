import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Barlow_Condensed, DM_Sans } from "next/font/google";

import { LocalBusinessJsonLd } from "@/components/local-business-jsonld";
import { ServiceWorkerRegister } from "@/components/service-worker-register";
import { SiteFooter } from "@/components/site-footer";
import { SiteChromeGate } from "@/components/site-chrome-gate";
import { SiteHeader } from "@/components/site-header";
import { ViewAsOwnerBanner } from "@/components/portal/view-as-banner";
import { SITE_NAME, SITE_URL, socialMetadata } from "@/lib/seo";
import { positioning } from "@/lib/site";

import { PWA_THEME_COLOR } from "./manifest";

import "./globals.css";

const dmSans = DM_Sans({
  variable: "--font-dm-sans",
  subsets: ["latin"],
});

const barlow = Barlow_Condensed({
  variable: "--font-barlow",
  subsets: ["latin"],
  weight: ["500", "600", "700"],
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: SITE_NAME,
    template: `%s · ${SITE_NAME}`,
  },
  description: positioning,
  applicationName: SITE_NAME,
  appleWebApp: {
    capable: true,
    title: "Panamerica",
    statusBarStyle: "black",
  },
  // Older iOS reads only the apple- prefixed tag; Next emits the generic one.
  other: { "apple-mobile-web-app-capable": "yes" },
  ...socialMetadata({
    title: SITE_NAME,
    description: positioning,
    path: "/",
  }),
};

export const viewport: Viewport = {
  themeColor: PWA_THEME_COLOR,
};

// Explicit props instead of the global LayoutProps<"/">, which only exists after `next build`/`next typegen`
// generates .next/types, so a plain `tsc --noEmit` on a fresh checkout failed.
export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html
      lang="en"
      className={`dark ${dmSans.variable} ${barlow.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col overflow-x-hidden bg-navy font-sans text-foreground">
        <LocalBusinessJsonLd />
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-gold focus:px-3 focus:py-2 focus:text-navy"
        >
          Skip to content
        </a>
        <SiteChromeGate>
          <SiteHeader />
        </SiteChromeGate>
        <ViewAsOwnerBanner />
        <main id="main" className="min-w-0 flex-1">
          {children}
        </main>
        <SiteChromeGate>
          <SiteFooter />
        </SiteChromeGate>
        <ServiceWorkerRegister />
      </body>
    </html>
  );
}
