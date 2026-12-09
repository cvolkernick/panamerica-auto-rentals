"use client";

import { useEffect, type ReactNode } from "react";

import type { PartnerOwnerKey } from "@/lib/public/partner-owners";

import { usePartnerOwners } from "./use-partner-owners";

/**
 * A static Partners entry that is a portal owner account. It renders only when that owner is in the live list (they have
 * set a public display name); until the list arrives, if it fails, or if the owner has no name, the entry is simply
 * absent. The card id is the owner's public slug, the target of the Marketplace "Listed by" link (/partners/#<slug>). If
 * the page was opened on that hash, scroll to it once it exists.
 */
export function OwnerArticle({
  ownerKey,
  className,
  children,
}: {
  ownerKey: PartnerOwnerKey;
  className?: string;
  children: ReactNode;
}) {
  const owners = usePartnerOwners();
  const slug = owners?.find((owner) => owner.partner === ownerKey)?.slug;
  useEffect(() => {
    if (slug && window.location.hash === `#${slug}`)
      document.getElementById(slug)?.scrollIntoView();
  }, [slug]);
  if (!slug) return null;
  return (
    <li>
      <article id={slug} className={className}>
        {children}
      </article>
    </li>
  );
}

/** The owner's live public display name. Nothing until it loads: there is no fallback name. */
export function OwnerName({ ownerKey }: { ownerKey: PartnerOwnerKey }) {
  const owners = usePartnerOwners();
  const name = owners?.find((owner) => owner.partner === ownerKey)?.name;
  return <span data-owner-name="">{name ?? null}</span>;
}
