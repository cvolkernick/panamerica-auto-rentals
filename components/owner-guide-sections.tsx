import "./owner-guide.css";

/**
 * The 4-page owner-portal handout as native sections on /management (Chris's option C).
 * Copy is word for word from the handout PDF; the screenshots are the PDF's demo
 * screens (Demo Owner, DEMO plates), served from /owner-guide/.
 */

function DemoShot({
  name,
  width,
  height,
  alt,
  style,
}: {
  name: string;
  width: number;
  height: number;
  alt: string;
  style?: React.CSSProperties;
}) {
  return (
    <figure className="np-fig" style={style}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`/owner-guide/shot-${name}.png`}
        width={width}
        height={height}
        alt={alt}
        loading="lazy"
        decoding="async"
      />
      <span className="np-badge">Demo data</span>
    </figure>
  );
}

function Top({ tag }: { tag: string }) {
  return (
    <div className="np-top">
      <div className="np-brand">
        Panamerica <span>Owner Portal</span>
      </div>
      <div className="np-tag">{tag}</div>
    </div>
  );
}

export function OwnerGuideSections() {
  return (
    <>
      <div className="np">
        <section className="np-sec" aria-labelledby="owner-guide-overview">
          <Top tag="Lee County, FL" />
          <div className="np-grid">
            <div>
              <h2 id="owner-guide-overview">
                Got a car sitting idle?
                <span className="gold">See what it earns.</span>
              </h2>
              <p className="np-lead">
                Panamerica owners get full transparency on their cars — earnings,
                expenses, utilization, and per-car performance, all in one
                dashboard. No chasing spreadsheets, no guessing what your car
                made.
              </p>
            </div>
            <DemoShot
              name="overview"
              width={1475}
              height={1006}
              alt="Owner portal Overview screen (demo data)"
            />
          </div>
          <p className="np-cap">
            <b>Demo screen.</b> Made-up example data only — not an actual client
            account or a promise of earnings.
          </p>
          <div className="np-cards four">
            <div className="np-card">
              <h3>Revenue</h3>
              <p>What your cars brought in, month by month.</p>
            </div>
            <div className="np-card">
              <h3>Expenses</h3>
              <p>Every cost, itemized and categorized.</p>
            </div>
            <div className="np-card">
              <h3>Net to owner</h3>
              <p>Your share after expenses and management.</p>
            </div>
            <div className="np-card">
              <h3>Utilization</h3>
              <p>Booked days, idle days, and daily rate.</p>
            </div>
          </div>
          <div className="np-banner">
            Month-to-month from day one — no minimum term.
          </div>
        </section>

        <section className="np-sec" aria-labelledby="owner-guide-earnings">
          <Top tag="Earnings" />
          <div className="np-grid">
            <div>
              <h2 id="owner-guide-earnings">
                Know what your car made — down to your share.
              </h2>
              <p className="np-lead">
                The Earnings view walks from gross revenue to owner share, so you
                can see exactly how your payout was reached.
              </p>
            </div>
            <DemoShot
              name="earnings"
              width={1475}
              height={1077}
              alt="Owner portal Earnings screen (demo data)"
            />
          </div>
          <p className="np-cap">
            <b>Demo screen.</b> Made-up example data only.
          </p>
          <div className="np-cards two">
            <div className="np-card">
              <h3>A clear payout statement</h3>
              <p>
                Gross trip earnings, less expenses, less fleet management —
                arriving at your owner share, with payout status and any amount
                still due.
              </p>
            </div>
            <div className="np-card">
              <h3>Car by car</h3>
              <p>
                Revenue and owner share are broken out for each vehicle,
                alongside trips, booked days, and average daily rate.
              </p>
            </div>
          </div>
        </section>

        <section className="np-sec" aria-labelledby="owner-guide-expenses">
          <Top tag="Expenses" />
          <div className="np-grid">
            <div>
              <h2 id="owner-guide-expenses">Every cost is itemized.</h2>
              <p className="np-lead">
                No mystery deductions. See what was spent, on which car, and why
                — before it ever reaches your statement.
              </p>
            </div>
            <DemoShot
              name="expenses"
              width={1475}
              height={1120}
              alt="Owner portal Expenses screen (demo data)"
            />
          </div>
          <p className="np-cap">
            <b>Demo screen.</b> Made-up example data only.
          </p>
          <div className="np-cards two">
            <div className="np-card">
              <h3>By category</h3>
              <p>
                Insurance, maintenance, cleaning, fuel, and tolls are grouped so
                you can spot where the money goes at a glance.
              </p>
            </div>
            <div className="np-card">
              <h3>Line by line</h3>
              <p>
                Each expense lists its date, description, vehicle, and amount,
                with receipts attached where available.
              </p>
            </div>
          </div>
        </section>

        <section className="np-sec" aria-labelledby="owner-guide-utilization">
          <Top tag="Utilization & Vehicle detail" />
          <h2 id="owner-guide-utilization" style={{ marginTop: "1.5rem" }}>
            How often is your car working?
          </h2>
          <p className="np-lead">
            Track booked days against idle days for every car, then drill into a
            single vehicle for its calendar, trips, upcoming reservations,
            statement, and expenses.
          </p>
          <DemoShot
            name="utilization"
            width={1475}
            height={780}
            alt="Owner portal Utilization screen (demo data)"
            style={{ marginTop: "1.25rem" }}
          />
          <p className="np-cap">
            <b>Demo screens.</b> Made-up example data only — not actual client
            results.
          </p>
          <div className="np-grid rev" style={{ marginTop: "1.25rem" }}>
            <div className="np-side">
              <p>
                Your car, your numbers, one local team — right here in Lee
                County, FL. Agreements are month-to-month from day one, with no
                minimum term.
              </p>
              <p>
                The owner portal is for Panamerica clients: your login is set up
                once your car is placed with us, so your numbers stay private to
                you.
              </p>
              <div className="np-cta">
                <div className="ph">
                  <a href="tel:+19043343975">Call or text +1 904-334-3975</a>
                </div>
                {/* The PDF reads "Check our industry-leading rates at
                    panamericafleet.com/management". On /management itself that
                    would be a self-link, so the URL is a button that
                    smooth-scrolls to the commission section (#management). */}
                <div className="rt">
                  Check our industry-leading rates at
                  <br />
                  <a href="#management">panamericafleet.com/management</a>
                </div>
              </div>
            </div>
            <DemoShot
              name="vehicle"
              width={1475}
              height={1386}
              alt="Owner portal Vehicle detail screen (demo data)"
            />
          </div>
        </section>
      </div>

      <div className="np-download">
        <a href="/owner-guide.pdf" download="panamerica-owner-guide.pdf">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 3v12" />
            <path d="m7 10 5 5 5-5" />
            <path d="M5 21h14" />
          </svg>
          Download the owner guide (PDF)
        </a>
      </div>
    </>
  );
}
