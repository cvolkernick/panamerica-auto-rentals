import type { Metadata } from "next";

import { Button } from "@/components/ui/button";
import { SITE_NAME, socialMetadata } from "@/lib/seo";

const title = "Getting your insurance set up";
const description =
  "Every rental needs full coverage, meaning comprehensive and collision, for the whole rental period. Liability-only and non-owner policies don't qualify. Here are your options.";

export const metadata: Metadata = {
  title,
  description,
  ...socialMetadata({
    title: `${title} · ${SITE_NAME}`,
    description,
    path: "/insurance",
  }),
};

const card = "rounded-xl bg-navy-mid p-6 ring-1 ring-white/10 sm:p-8";
const body = "text-base leading-relaxed text-white/80 sm:text-lg";
const link =
  "text-gold underline decoration-gold/40 underline-offset-4 hover:text-white";
const strong = "font-semibold text-white";

function OptionNumber({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-12 shrink-0 items-center justify-center rounded-full bg-gold font-heading text-xl font-bold text-navy"
    >
      {n}
    </span>
  );
}

export default function InsurancePage() {
  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">
        Renter guide
      </p>
      <h1 className="mt-3 text-4xl font-bold text-white sm:text-5xl">
        Getting your insurance set up
      </h1>

      <div className={"mt-8 border-l-4 border-gold " + card}>
        <p className={body}>
          Every rental needs <strong className={strong}>full coverage</strong>,
          meaning{" "}
          <strong className={strong}>comprehensive and collision</strong>, for
          the whole rental period. Liability-only and non-owner policies
          don&apos;t qualify. Here are your options:
        </p>
      </div>

      <ol aria-label="Insurance options" className="mt-6 grid list-none gap-6">
        <li
          className={
            "flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-6 " + card
          }
        >
          <OptionNumber n={1} />
          <div className="min-w-0">
            <p className={body}>
              <strong className={strong}>Your own policy</strong> (usually the
              cheapest for a week or longer). Contact an insurer, tell them
              it&apos;s for a rental, and ask for full coverage. Check with your
              insurer whether they need the car&apos;s details on the policy.
            </p>
            <p className={"mt-3 " + body}>
              <strong className={strong}>
                Coverage through Auto Policy Guru:
              </strong>{" "}
              <a
                href="https://autopolicyguru.com/form/"
                target="_blank"
                rel="noopener noreferrer"
                className={link}
              >
                https://<wbr />autopolicyguru.com/form/
              </a>
            </p>
          </div>
        </li>

        <li
          className={
            "flex flex-col gap-4 sm:flex-row sm:items-center sm:gap-6 " + card
          }
        >
          <OptionNumber n={2} />
          <p className={"min-w-0 " + body}>
            <strong className={strong}>Trip insurance through Bonzah:</strong>{" "}
            <a
              href="https://bonzah.com"
              target="_blank"
              rel="noopener noreferrer"
              className={link}
            >
              https://<wbr />bonzah.com
            </a>
          </p>
        </li>

        <li
          className={
            "flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-6 " + card
          }
        >
          <OptionNumber n={3} />
          <p className={"min-w-0 " + body}>
            <strong className={strong}>Trip insurance at checkout.</strong>{" "}
            You&apos;ll see trip insurance options when you book. They&apos;re usually a
            bit more expensive, but they work as a fallback in a pinch.
          </p>
        </li>
      </ol>

      <div className={"mt-6 border-l-4 border-gold " + card}>
        <p className={body + " break-words"}>
          Want to learn more about how rental car insurance works? GEICO has a
          helpful guide:{" "}
          <a
            href="https://www.geico.com/living/everything-you-need-to-know-about-rental-car-insurance/#what-is-rental-car-insurance"
            target="_blank"
            rel="noopener noreferrer"
            className={link}
          >
            https://<wbr />www.geico.com/living/everything-you-need-to-know-about-rental-car-insurance/#what-is-rental-car-insurance
          </a>
        </p>
      </div>

      <div className={"mt-6 border-l-4 border-gold " + card}>
        <p className={body}>
          If you&apos;ll be driving for rideshare or delivery, make sure your
          coverage includes it. Many policies exclude that unless you add it,
          so get it confirmed in writing.
        </p>
      </div>

      <div className={"mt-6 border-l-4 border-gold " + card}>
        <p className={body}>
          Once your coverage is in place, you can submit it during the booking
          process. If you can&apos;t find where to submit it, just ask us for more
          details.
        </p>
      </div>

      <div className={"mt-6 border-l-4 border-white/40 " + card}>
        <p className={body}>
          <strong className={strong}>Please note:</strong> we can&apos;t guarantee
          that our vehicles will be accepted by any rideshare or delivery
          company. Please confirm the vehicle qualifies before booking. We have
          no control over their policies, and vehicle eligibility is set by
          their terms of service, not ours.
        </p>
      </div>

      <div className="mt-10">
        <Button
          asChild
          className="h-auto min-h-11 whitespace-normal bg-gold px-5 py-3 text-center font-heading tracking-[0.08em] text-navy hover:bg-gold/90"
        >
          <a href="/renter-insurance-guide.pdf" download>
            Download the renter insurance guide (PDF)
          </a>
        </Button>
      </div>
    </div>
  );
}

