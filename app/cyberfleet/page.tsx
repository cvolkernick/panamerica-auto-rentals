import type { Metadata } from "next";

import { Button } from "@/components/ui/button";
import { SITE_NAME, socialMetadata } from "@/lib/seo";

import styles from "./cyberfleet.module.css";

const description =
  "Coming soon. An interest list for fleet operators and car owners who want to hear how a self-driving Cybercab fleet could work in Southwest Florida. Not a Tesla program and not an offer.";

export const metadata: Metadata = {
  title: "Cyber Fleet — Coming soon",
  description,
  ...socialMetadata({
    title: `Cyber Fleet — Coming soon · ${SITE_NAME}`,
    description,
    path: "/cyberfleet",
  }),
};

const quote = "Plans are worthless, but planning is everything.";

const teslaVideos = {
  firstOnPage: { src: "/cyberfleet/tesla-1.mp4" },
  secondOnPage: { src: "/cyberfleet/tesla-2.mp4" },
} as const;

function TeslaClip({ src }: { src: string }) {
  return (
    <figure className={styles.videoFrame}>
      <div className={styles.videoStage}>
        <video
          className={styles.video}
          src={src}
          muted
          autoPlay
          loop
          playsInline
          controls
          preload="metadata"
        >
          Your browser cannot play this video.
        </video>
      </div>
      <figcaption className={styles.videoCredit}>
        Video: Tesla · Credit: Tesla
      </figcaption>
    </figure>
  );
}

export default function CyberfleetPage() {
  return (
    <div className={styles.shell}>
      <div
        className={`${styles.inner} mx-auto flex max-w-3xl flex-col gap-10 px-4 py-14 sm:px-6 sm:py-20`}
      >
        <p className="font-heading text-[0.7rem] tracking-[0.32em] text-white/55 uppercase">
          Panamerica Auto Rentals
        </p>

        <header id="hero">
          <p
            className={`${styles.badge} inline-flex rounded-full bg-gold/12 px-3 py-1.5 font-heading text-[0.7rem] tracking-[0.28em] text-gold uppercase`}
          >
            Coming soon
          </p>
          <h1 className="mt-6 text-4xl leading-[0.95] font-bold text-white sm:text-5xl lg:text-6xl">
            Get your fleet ahead of the autonomy curve.
          </h1>
          <p className="mt-5 text-lg leading-relaxed text-white/80 sm:text-xl">
            {"Self-driving cars will change how rental fleets run. We're building the list now so we're ready to coordinate it here when terms land."}
          </p>
          <div className="mt-6">
            <Button
              asChild
              className={`${styles.cta} h-12 bg-gold px-6 font-heading tracking-[0.18em] text-navy uppercase hover:bg-gold/90`}
            >
              <a href="#get-on-the-list">Get on the list</a>
            </Button>
          </div>
        </header>

        <TeslaClip src={teslaVideos.secondOnPage.src} />

        <section aria-labelledby="why-now" className="flex flex-col gap-6">
          <h2 id="why-now" className="font-heading text-3xl font-bold text-white">
            {"Why we're getting ready now"}
          </h2>
          <blockquote
            id="quote"
            className={`${styles.quote} rounded-xl bg-navy-mid/70 px-6 py-6 sm:px-8 sm:py-8`}
          >
            <p className="font-heading text-2xl leading-snug tracking-[0.06em] text-gold normal-case sm:text-3xl">
              {'"' + quote + '"'}
            </p>
            <footer className="mt-4 font-heading text-xs tracking-[0.22em] text-white/50 uppercase">
              — Dwight D. Eisenhower
            </footer>
          </blockquote>
          <p className="text-base leading-relaxed text-white/80">
            {"We run a rental fleet in Lee County, Florida today. If cars can drive themselves to the next renter, a lot changes: who handles handoffs, how many days a car can earn, and what upkeep looks like. We'd rather be ready to coordinate that transition here than wait and react."}
          </p>
        </section>

        <TeslaClip src={teslaVideos.firstOnPage.src} />

        <section className={`${styles.glass} rounded-xl px-6 py-6 sm:px-8 sm:py-8`}>
          <h2 className="font-heading text-[0.7rem] tracking-[0.28em] text-[color:var(--cf-cyan)] uppercase">
            What the list is
          </h2>
          <p className="mt-4 text-base leading-relaxed text-white/80">
            {"Cyber Fleet is how Panamerica is coordinating interest in a self-driving fleet in Southwest Florida. We're lining up fleet operators, fleet managers, and car owners (one car is enough) so we can organize the local setup once there are real terms to plan around. It's separate from our current fleet management plan. Anything you run today stays exactly as it is."}
          </p>
        </section>

        <section className={`${styles.glass} rounded-xl px-6 py-6 sm:px-8 sm:py-8`}>
          <h2 className="font-heading text-[0.7rem] tracking-[0.28em] text-[color:var(--cf-cyan)] uppercase">
            What you get by joining
          </h2>
          <ul className="mt-4 list-disc space-y-3 pl-5 text-base leading-relaxed text-white/80">
            <li>{"A follow-up from us once there are terms we can actually plan around."}</li>
            <li>{"Early word on how we'll structure it, and a chance to tell us what you'd need to take part."}</li>
            <li>{"No cost, and joining doesn't commit you to anything."}</li>
          </ul>
        </section>

        <div className="flex flex-col gap-3">
          <p id="plain-note" className={`${styles.plainNote} text-center text-xs leading-relaxed text-white/55`}>
            {"Cyber Fleet isn't a Tesla program. It isn't an offer of any kind, including an investment. And self-driving rentals aren't running in Southwest Florida yet."}
          </p>

          <section
            id="get-on-the-list"
            className={`${styles.glass} scroll-mt-20 rounded-xl px-6 py-6 sm:px-8 sm:py-8`}
            aria-labelledby="get-on-the-list-heading"
          >
            <h2 id="get-on-the-list-heading" className="font-heading text-3xl font-bold text-white">
              Get on the list
            </h2>
            <p className="mt-3 text-base leading-relaxed text-white/75">
              Text or email us with:
            </p>
            <ul className="mt-3 list-disc space-y-2 pl-5 text-base leading-relaxed text-white/75">
              <li>{"Your name"}</li>
              <li>{"How many cars you run or manage today (one is fine)"}</li>
              <li>{"Where you're based"}</li>
              <li>{"One line on what you're curious about"}</li>
            </ul>
            <p className="mt-4 text-base leading-relaxed text-white/75">
              {"Start your message with \"Cyber Fleet\" so it goes straight onto the list."}
            </p>
            <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
              <Button
                asChild
                className={`${styles.cta} h-12 bg-gold px-6 font-heading tracking-[0.18em] text-navy uppercase hover:bg-gold/90`}
              >
                <a href="sms:+19043343975">Text us to join</a>
              </Button>
              <a
                href="mailto:panamerica.cars@gmail.com?subject=Cyber%20Fleet%20interest%20list"
                className="inline-flex min-h-12 items-center justify-center text-center text-sm text-gold hover:underline sm:justify-start"
              >
                Or email panamerica.cars@gmail.com
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
