import type { Metadata } from "next";

import { LegalPage } from "@/components/legal-page";
import { legalMarkdown } from "@/lib/legal-content";
import { SITE_NAME, socialMetadata } from "@/lib/seo";

const title = "Terms of Service";
const description =
  "These terms apply to Panamerica Portal, an internal tool operated by Panamerica Auto Rentals (Panamerica Auto, LLC).";

export const metadata: Metadata = {
  title,
  description,
  ...socialMetadata({
    title: `${title} · ${SITE_NAME}`,
    description,
    path: "/terms",
  }),
};

export default function TermsPage() {
  return <LegalPage markdown={legalMarkdown("terms-of-service")} />;
}
