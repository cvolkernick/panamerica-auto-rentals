import type { Metadata } from "next";
import Link from "next/link";

import { AgreementDocument } from "@/components/agreement-document";
import { Button } from "@/components/ui/button";
import {
  agreementForPlan,
  agreementMarkdown,
  agreementPdfHref,
  exhibitA,
  exhibitAPdfHref,
  planDisclaimer,
} from "@/lib/agreements";
import { SITE_NAME, socialMetadata } from "@/lib/seo";
import { getContactEmail, managementPlan } from "@/lib/site";

const doc = agreementForPlan(managementPlan);
const description = `${doc.title} for ${SITE_NAME}. ${planDisclaimer}`;

export const metadata: Metadata = {
  title: doc.title,
  description,
  ...socialMetadata({
    title: `${doc.title} · ${SITE_NAME}`,
    description,
    path: "/management/agreement",
  }),
};

export default function ManagementAgreementPage() {
  const email = getContactEmail();
  const pdfHref = agreementPdfHref(doc);

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">
        Fleet Management
      </p>
      <h1 className="mt-3 w-full max-w-full text-base font-bold leading-snug tracking-normal text-balance wrap-anywhere text-white sm:text-4xl sm:leading-tight sm:tracking-[0.12em] md:text-5xl">
        {doc.title}
      </h1>
      <p className="mt-3 text-base leading-relaxed text-white/65">
        {doc.subtitle}
      </p>

      <div className="mt-8 flex min-w-0 flex-col gap-3 sm:flex-row sm:flex-wrap">
        <Button
          asChild
          className="h-11 w-full bg-gold px-5 font-heading tracking-[0.16em] text-navy uppercase hover:bg-gold/90 sm:w-auto"
        >
          <a href={pdfHref} download={doc.pdfFile}>
            Download PDF
          </a>
        </Button>
        <Button
          asChild
          variant="outline"
          className="h-11 w-full border-white/20 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 sm:w-auto"
        >
          <a href={pdfHref} target="_blank" rel="noreferrer">
            Open PDF
          </a>
        </Button>
        <Button
          asChild
          variant="outline"
          className="h-11 w-full border-white/20 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 sm:w-auto"
        >
          <a href={exhibitAPdfHref()} target="_blank" rel="noreferrer">
            {exhibitA.title}
          </a>
        </Button>
        <Button
          asChild
          variant="ghost"
          className="h-11 w-full px-5 font-heading tracking-[0.16em] text-white/70 uppercase hover:text-white sm:w-auto"
        >
          <Link href="/management">Fleet Management</Link>
        </Button>
      </div>

      <article className="mt-10 w-full min-w-0 space-y-5 text-base leading-relaxed wrap-anywhere text-white/80">
        {doc.paragraphs.map((paragraph) => (
          <p key={paragraph}>{paragraph}</p>
        ))}
      </article>

      <section
        aria-label="Full Fleet Management Agreement"
        className="mt-12 w-full min-w-0 border-t border-white/10 pt-4"
      >
        <AgreementDocument
          id="agreement"
          markdown={agreementMarkdown("management-agreement")}
        />
      </section>

      <section
        aria-label="Exhibit A (Vehicle Schedule)"
        className="mt-12 w-full min-w-0 border-t border-white/10 pt-4"
      >
        <AgreementDocument
          id="exhibit-a"
          markdown={agreementMarkdown("exhibit-a-vehicle-schedule")}
        />
      </section>

      <p className="mt-10 text-sm leading-relaxed text-white/55">
        {planDisclaimer} Questions:{" "}
        <a href={`mailto:${email}`} className="text-gold hover:underline">
          {email}
        </a>
        .
      </p>
    </div>
  );
}
