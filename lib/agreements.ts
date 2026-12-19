import { readFileSync } from "node:fs";
import { join } from "node:path";

import agreementsData from "@/data/agreements.json";
import { managementPlan, type OwnerPlan } from "@/lib/site";

export type AgreementStatus = "final";

export type PlanAgreement = {
  slug: string;
  title: string;
  subtitle: string;
  pdfFile: string;
  /** "owner" = owner-supplied PDF in public/plans; the stub generator skips it. */
  pdfSource?: "owner" | "generated";
  status: AgreementStatus;
  paragraphs: string[];
};

export const planDisclaimer = agreementsData.disclaimer;

export const planAgreements = agreementsData.documents as PlanAgreement[];

/** Exhibit A (Vehicle Schedule) is shared by every plan agreement. */
export const exhibitA = agreementsData.exhibitA;

export function exhibitAPdfHref(): string {
  return `/plans/${exhibitA.pdfFile}`;
}

const agreementsBySlug = new Map(
  planAgreements.map((doc) => [doc.slug, doc] as const)
);

if (!agreementsBySlug.has(managementPlan.slug)) {
  throw new Error(`missing plan agreement for ${managementPlan.slug}`);
}

export function agreementForPlan(plan: OwnerPlan): PlanAgreement {
  const doc = agreementsBySlug.get(plan.slug);
  if (!doc) {
    throw new Error(`missing plan agreement for ${plan.slug}`);
  }
  return doc;
}

export function agreementBySlug(slug: string): PlanAgreement | undefined {
  return agreementsBySlug.get(slug);
}

export function agreementHref(): string {
  return "/management/agreement";
}

export function agreementPdfHref(doc: PlanAgreement): string {
  return `/plans/${doc.pdfFile}`;
}

/**
 * Full text of the owner-final Fleet Management Agreement and Exhibit A
 * (Markdown converted from the same source documents as the PDFs in
 * public/plans/), shown on /management/agreement.
 */
export type AgreementDocumentId =
  | "management-agreement"
  | "exhibit-a-vehicle-schedule";

export function agreementMarkdown(id: AgreementDocumentId): string {
  return readFileSync(join(process.cwd(), "content/agreements", id + ".md"), "utf8");
}
