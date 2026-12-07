"use client";

import { useEffect, type ReactNode } from "react";

import type { PartnerOwnerKey } from "@/lib/public/partner-owners";

import { usePartnerOwners } from "./use-partner-owners";

/**
 * A static Partners entry that is a portal owner account. The server-rendered card ships a safe fallback name; once the
 * live public name arrives the name is replaced and the card gets id = the owner's public slug, which is the target of
 * the Marketplace "Listed by" link (/partners/#<slug>). If the page was opened on that hash, scroll to it once it exists.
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
  return (
    <article id={slug} className={className}>
      {children}
    </article>
  );
}

/** The owner's live public name, or the fallback until it loads (or if it cannot). */
export function OwnerName({
  ownerKey,
  fallback,
}: {
  ownerKey: PartnerOwnerKey;
  fallback: string;
}) {
  const owners = usePartnerOwners();
  const name = owners?.find((owner) => owner.partner === ownerKey)?.name;
  return <span data-owner-name="">{name ?? fallback}</span>;
}
