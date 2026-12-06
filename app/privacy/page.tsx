import type { Metadata } from "next";

import { LegalPage } from "@/components/legal-page";
import { legalMarkdown } from "@/lib/legal-content";
import { SITE_NAME, socialMetadata } from "@/lib/seo";

const title = "Privacy Policy";
const description =
  "Panamerica Auto Rentals (Panamerica Auto, LLC) operates Panamerica Portal. The company's website is https://www.panamericafleet.com.";

export const metadata: Metadata = {
  title,
  description,
  ...socialMetadata({
    title: `${title} · ${SITE_NAME}`,
    description,
    path: "/privacy",
  }),
};

export default function PrivacyPage() {
  return <LegalPage markdown={legalMarkdown("privacy-policy")} />;
}
