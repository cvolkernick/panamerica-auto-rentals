import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { fleetPageVehicles, fleetVehicles } from "../../data/fleet";
import {
  emailSource,
  matchFleetVehicle,
  parseAvailabilityEmail,
  parseLongDate,
  parseSlashDate,
  trackedAvailabilitySlugs,
  type AvailabilityEvent,
} from "../../lib/public/availability-email";
import {
  canonicalReceivedAt,
  ingestAvailabilityEmails,
  parseEmailBatch,
} from "../../lib/portal/fleet-availability-sync";
import { handleFleetAvailability } from "../../lib/public/fleet-availability-endpoint";
import { buildFleetAvailability, loadFleetAvailability } from "../../lib/public/fleet-availability";
import { handlePortal } from "../../lib/portal/handler";
import { resetTeamRateLimit } from "../../lib/portal/team";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { devEnv, PANAMERICA } from "./support";
import {
  turoBooked,
  turoCancelled,
  turoChanged,
  turoMessage,
  wheelbaseBooked,
  wheelbaseCancelled,
  wheelbaseChanged,
  wheelbaseDocumentsSigned,
  wheelbaseRequest,
} from "./fleet-availability-email-fixtures";

const TRACKED = ["corolla-2022", "corolla-2024", "r1s-2023", "model-3-2022", "rio-2016", "soul-2014", "bmw-330i-xdrive-2019", "optima-2015"];
const PARTNER = [
  "wrangler-2025",
  "k4-2025",
  "sentra-2025",
  "santa-fe-2025",
  "elantra-2024",
  "pathfinder-2025",
  "traverse-2019",
  "telluride-2021",
  "kona-2021",
];

function event(result: ReturnType<typeof parseAvailabilityEmail>): AvailabilityEvent {
  assert.equal(result.kind, "event", JSON.stringify(result));
  return (result as { kind: "event"; event: AvailabilityEvent }).event;
}

function vehicleOf(slug: string) {
  const v = fleetVehicles.find((x) => x.slug === slug);
  assert.ok(v, slug);
  return v!;
}

describe("tracked cars", () => {
  test("the 8 Panamerica /fleet cars are tracked; the 9 SafeWheels partner cars and hidden cars are not", () => {
    assert.deepEqual([...trackedAvailabilitySlugs()].sort(), [...TRACKED].sort());
    const partners = fleetPageVehicles().filter((v) => v.partner).map((v) => v.slug);
    assert.deepEqual(partners.sort(), [...PARTNER].sort());
    assert.equal(fleetPageVehicles().length, 17);
  });
});

describe("vehicle matcher", () => {
  test("every tracked car matches by 'Make Model Year' (Turo) and 'Year Make Model' (Wheelbase)", () => {
    for (const slug of TRACKED) {
      const v = vehicleOf(slug);
      assert.deepEqual(matchFleetVehicle(v.make + " " + v.model + " " + v.year), { kind: "tracked", slug }, slug);
      assert.deepEqual(matchFleetVehicle(v.year + " " + v.make + " " + v.model), { kind: "tracked", slug }, slug);
    }
  });

  test("every partner car is recognised as untracked (ignored, not an error)", () => {
    for (const slug of PARTNER) {
      const v = vehicleOf(slug);
      assert.deepEqual(matchFleetVehicle(v.make + " " + v.model + " " + v.year), { kind: "untracked", slug }, slug);
    }
    assert.deepEqual(matchFleetVehicle("Tesla Model 3 2020"), { kind: "untracked", slug: "model-3-2020" });
  });

  test("2022 vs 2024 Corolla: the year decides; no year is ambiguous, never a guess", () => {
    assert.deepEqual(matchFleetVehicle("Toyota Corolla 2022"), { kind: "tracked", slug: "corolla-2022" });
    assert.deepEqual(matchFleetVehicle("Toyota Corolla 2024"), { kind: "tracked", slug: "corolla-2024" });
    assert.deepEqual(matchFleetVehicle("your Toyota Corolla"), { kind: "ambiguous" });
    assert.deepEqual(matchFleetVehicle("your Tesla Model 3"), { kind: "ambiguous" });
    assert.deepEqual(matchFleetVehicle("Toyota Corolla 2023"), { kind: "ambiguous" });
    assert.deepEqual(matchFleetVehicle("Toyota Corolla 2022 and Toyota Corolla 2024"), { kind: "ambiguous" });
  });

  test("a unique make + model matches without a year; unknown cars are unmatched", () => {
    assert.deepEqual(matchFleetVehicle("your Kia Soul"), { kind: "tracked", slug: "soul-2014" });
    assert.deepEqual(matchFleetVehicle("your Rivian R1S"), { kind: "tracked", slug: "r1s-2023" });
    assert.deepEqual(matchFleetVehicle("2019 Honda Civic"), { kind: "unmatched" });
  });
});

describe("dates and senders", () => {
  test("date formats", () => {
    assert.equal(parseSlashDate("12/17/26"), "2026-12-17");
    assert.equal(parseSlashDate("1/6/2027"), "2027-01-06");
    assert.equal(parseSlashDate("2/30/27"), null);
    assert.equal(parseLongDate("Friday, December 11, 2026"), "2026-12-11");
    assert.equal(parseLongDate("Sept 3, 2027"), "2027-09-03");
    assert.equal(parseLongDate("Smarch 3, 2027"), null);
  });
  test("only Turo and Wheelbase/Outdoorsy senders count", () => {
    assert.equal(emailSource("Turo <noreply@mail.turo.com>"), "turo");
    assert.equal(emailSource("Alexa <123-x-bookings@reply.outdoorsy.co>"), "wheelbase");
    assert.equal(emailSource("Wheelbase <support@wheelbasepro.com>"), "wheelbase");
    assert.equal(emailSource("Evil <noreply@turo.com.evil.example>"), null);
    assert.equal(emailSource("someone@gmail.com"), null);
  });
});

describe("Turo parsing", () => {
  test("booking: slug, reservation id, inclusive dates; co-host copy parses the same", () => {
    const e = event(parseAvailabilityEmail(turoBooked("Toyota Corolla 2024", "12/23/26 10:00 am", "1/6/27 10:00 am", "70000001")));
    assert.deepEqual(
      { s: e.source, id: e.externalId, st: e.status, slug: e.fleetSlug, a: e.startDate, b: e.endDate },
      { s: "turo", id: "70000001", st: "booked", slug: "corolla-2024", a: "2026-12-23", b: "2027-01-06" },
    );
    const copy = event(
      parseAvailabilityEmail(turoBooked("Toyota Corolla 2024", "12/23/26 10:00 am", "1/6/27 10:00 am", "70000001", { cohost: true })),
    );
    assert.equal(copy.externalId, "70000001");
    assert.equal(copy.fleetSlug, "corolla-2024");
  });

  test("change: new dates from the trip block", () => {
    const e = event(parseAvailabilityEmail(turoChanged("Toyota Corolla 2022", "12/11/26 4:00 PM", "12/13/26 4:00 PM", "70000002")));
    assert.equal(e.status, "booked");
    assert.equal(e.fleetSlug, "corolla-2022");
    assert.equal(e.startDate, "2026-12-11");
    assert.equal(e.endDate, "2026-12-13");
  });

  test("cancellation by guest and by Turo", () => {
    const g = event(parseAvailabilityEmail(turoCancelled("Tesla Model 3 2022", "1/21/27 8:00 PM", "1/28/27 8:00 PM", "70000003")));
    assert.equal(g.status, "cancelled");
    assert.equal(g.fleetSlug, "model-3-2022");
    const t = event(
      parseAvailabilityEmail(turoCancelled("Toyota Corolla 2024", "12/18/26 3:00 PM", "12/19/26 3:00 PM", "70000004", { byTuro: true })),
    );
    assert.equal(t.status, "cancelled");
    assert.equal(t.externalId, "70000004");
  });

  test("every tracked car parses from a Turo booking", () => {
    for (const slug of TRACKED) {
      const v = vehicleOf(slug);
      const e = event(parseAvailabilityEmail(turoBooked(v.make + " " + v.model + " " + v.year, "12/20/26 9:00 AM", "12/21/26 9:00 AM", "7100" + v.year)));
      assert.equal(e.fleetSlug, slug);
    }
  });

  test("partner cars, messages and non-Turo senders are ignored with a reason", () => {
    assert.deepEqual(parseAvailabilityEmail(turoBooked("Hyundai Santa Fe 2025", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000005")), {
      kind: "ignored",
      reason: "untracked_vehicle",
      source: "turo",
    });
    for (const slug of PARTNER) {
      const v = vehicleOf(slug);
      const r = parseAvailabilityEmail(turoBooked(v.make + " " + v.model + " " + v.year, "12/20/26 9:00 AM", "12/21/26 9:00 AM", "72000001"));
      assert.equal(r.kind, "ignored", slug);
    }
    assert.equal((parseAvailabilityEmail(turoMessage("Rivian R1S")) as { reason: string }).reason, "not_a_booking_change");
    const spoof = { ...turoBooked("Toyota Corolla 2024", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000006"), from: "x@evil.example" };
    assert.equal((parseAvailabilityEmail(spoof) as { reason: string }).reason, "unknown_sender");
  });

  test("a booking without a year in the block is refused as ambiguous for the Corolla", () => {
    const e = turoBooked("Toyota Corolla", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000007");
    assert.equal((parseAvailabilityEmail(e) as { reason: string }).reason, "ambiguous_vehicle");
  });

  test("no renter data in the parsed event", () => {
    const e = event(parseAvailabilityEmail(turoBooked("Kia Soul 2014", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000008")));
    assert.doesNotMatch(JSON.stringify(e), /Alexa|555|\$|drivers/);
  });
});

describe("Wheelbase parsing", () => {
  test("booking (completed reservation)", () => {
    const e = event(parseAvailabilityEmail(wheelbaseBooked("2016 Kia Rio", "Friday, December 11, 2026", "Monday, December 14, 2026", "18000001")));
    assert.deepEqual(
      { s: e.source, id: e.externalId, st: e.status, slug: e.fleetSlug, a: e.startDate, b: e.endDate },
      { s: "wheelbase", id: "18000001", st: "booked", slug: "rio-2016", a: "2026-12-11", b: "2026-12-14" },
    );
  });
  test("every tracked car parses from a Wheelbase booking", () => {
    for (const slug of TRACKED) {
      const v = vehicleOf(slug);
      const e = event(parseAvailabilityEmail(wheelbaseBooked(v.year + " " + v.make + " " + v.model, "December 20, 2026", "December 22, 2026", "1800" + v.year)));
      assert.equal(e.fleetSlug, slug);
    }
  });
  test("change", () => {
    const e = event(parseAvailabilityEmail(wheelbaseChanged("2022 Toyota Corolla", "Saturday, December 26, 2026", "Tuesday, December 29, 2026", "18000002")));
    assert.equal(e.status, "booked");
    assert.equal(e.fleetSlug, "corolla-2022");
    assert.equal(e.startDate, "2026-12-26");
    assert.equal(e.endDate, "2026-12-29");
  });
  test("cancellation with and without the booking block", () => {
    const full = event(
      parseAvailabilityEmail(
        wheelbaseCancelled("18000003", { car: "2016 Kia Rio", pickup: "December 20, 2026", ret: "December 22, 2026" }),
      ),
    );
    assert.equal(full.status, "cancelled");
    assert.equal(full.fleetSlug, "rio-2016");
    const bare = event(parseAvailabilityEmail(wheelbaseCancelled("18000004")));
    assert.equal(bare.status, "cancelled");
    assert.equal(bare.fleetSlug, null);
    assert.equal(bare.externalId, "18000004");
  });
  test("requests, signed documents and partner cars are ignored", () => {
    assert.equal(parseAvailabilityEmail(wheelbaseRequest("2016 Kia Rio", "December 9, 2026", "December 12, 2026", "18000005")).kind, "ignored");
    assert.equal(parseAvailabilityEmail(wheelbaseDocumentsSigned("18000006")).kind, "ignored");
    assert.equal(
      (parseAvailabilityEmail(wheelbaseBooked("2021 Kia Telluride", "December 20, 2026", "December 22, 2026", "18000007")) as { reason: string }).reason,
      "untracked_vehicle",
    );
  });
});

async function rows(db: MemoryD1) {
  return (
    await db
      .prepare("SELECT fleet_slug, source, external_id, start_date, end_date, status, source_message_id FROM fleet_availability_bookings ORDER BY id")
      .all<Record<string, unknown>>()
  ).results;
}

describe("idempotent ingest", () => {
  test("replay is a no-op; co-host duplicate is unchanged", async () => {
    const db = createMemoryD1();
    const booked = turoBooked("Toyota Corolla 2024", "12/23/26 10:00 am", "1/6/27 10:00 am", "70000010");
    const first = await ingestAvailabilityEmails(db, [booked], "Forge test");
    assert.equal(first[0].result.outcome, "inserted");
    const again = await ingestAvailabilityEmails(db, [booked, { ...booked, messageId: "copy" }], "Forge test");
    assert.deepEqual(again.map((r) => r.result.outcome), ["unchanged", "unchanged"]);
    assert.equal((await rows(db)).length, 1);
  });

  test("change then cancel; an older booking email arriving late cannot undo either", async () => {
    const db = createMemoryD1();
    await ingestAvailabilityEmails(db, [turoBooked("Kia Soul 2014", "12/20/26 9:00 AM", "12/22/26 9:00 AM", "70000011", { receivedAt: "2026-12-10T10:00:00Z" })], "t");
    const changed = await ingestAvailabilityEmails(db, [turoChanged("Kia Soul 2014", "12/21/26 9:00 AM", "12/25/26 9:00 AM", "70000011", { receivedAt: "2026-12-11T10:00:00Z" })], "t");
    assert.equal(changed[0].result.outcome, "updated");
    let r = await rows(db);
    assert.equal(r[0].start_date, "2026-12-21");
    assert.equal(r[0].end_date, "2026-12-25");

    const late = await ingestAvailabilityEmails(db, [turoBooked("Kia Soul 2014", "12/20/26 9:00 AM", "12/22/26 9:00 AM", "70000011", { receivedAt: "2026-12-10T10:00:00Z", messageId: "late" })], "t");
    assert.equal(late[0].result.outcome, "stale");
    r = await rows(db);
    assert.equal(r[0].start_date, "2026-12-21");

    await ingestAvailabilityEmails(db, [turoCancelled("Kia Soul 2014", "12/21/26 9:00 AM", "12/25/26 9:00 AM", "70000011", { receivedAt: "2026-12-12T10:00:00Z" })], "t");
    const lateChange = await ingestAvailabilityEmails(db, [turoChanged("Kia Soul 2014", "12/21/26 9:00 AM", "12/25/26 9:00 AM", "70000011", { receivedAt: "2026-12-11T10:00:00Z", messageId: "late2" })], "t");
    assert.equal(lateChange[0].result.outcome, "stale");
    r = await rows(db);
    assert.equal(r[0].status, "cancelled");
  });

  test("a batch is applied oldest-first regardless of order sent", async () => {
    const db = createMemoryD1();
    await ingestAvailabilityEmails(
      db,
      [
        turoCancelled("Toyota Corolla 2022", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000012", { receivedAt: "2026-12-12T00:00:00Z" }),
        turoBooked("Toyota Corolla 2022", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000012", { receivedAt: "2026-12-11T00:00:00Z" }),
      ],
      "t",
    );
    assert.equal((await rows(db))[0].status, "cancelled");
  });

  test("a cancellation that arrives before its booking stays cancelled", async () => {
    const db = createMemoryD1();
    await ingestAvailabilityEmails(db, [turoCancelled("Rivian R1S 2023", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000013", { receivedAt: "2026-12-12T00:00:00Z" })], "t");
    const late = await ingestAvailabilityEmails(db, [turoBooked("Rivian R1S 2023", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000013", { receivedAt: "2026-12-11T00:00:00Z" })], "t");
    assert.equal(late[0].result.outcome, "stale");
    assert.equal((await rows(db))[0].status, "cancelled");
  });

  test("a bare Wheelbase cancellation cancels a stored reservation by id, and never creates one", async () => {
    const db = createMemoryD1();
    const none = await ingestAvailabilityEmails(db, [wheelbaseCancelled("18000020")], "t");
    assert.deepEqual(none[0].result, { outcome: "ignored", reason: "no_stored_reservation" });
    await ingestAvailabilityEmails(db, [wheelbaseBooked("2016 Kia Rio", "December 20, 2026", "December 22, 2026", "18000020")], "t");
    const cancel = await ingestAvailabilityEmails(db, [wheelbaseCancelled("18000020")], "t");
    assert.equal(cancel[0].result.outcome, "updated");
    const r = await rows(db);
    assert.equal(r.length, 1);
    assert.equal(r[0].status, "cancelled");
    assert.equal(r[0].start_date, "2026-12-20", "dates kept");
  });

  test("partner-car and junk emails write nothing; stored rows hold no renter data", async () => {
    const db = createMemoryD1();
    const out = await ingestAvailabilityEmails(
      db,
      [
        turoBooked("Nissan Pathfinder 2025", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000014"),
        wheelbaseRequest("2016 Kia Rio", "December 9, 2026", "December 12, 2026", "18000021"),
        { ...turoBooked("Kia Soul 2014", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000015"), receivedAt: "yesterday" },
        turoBooked("Kia Soul 2014", "12/20/26 9:00 AM", "12/21/26 9:00 AM", "70000016"),
      ],
      "t",
    );
    assert.deepEqual(out.map((o) => o.result.outcome), ["ignored", "ignored", "ignored", "inserted"]);
    const stored = JSON.stringify(await db.prepare("SELECT * FROM fleet_availability_bookings").all());
    assert.doesNotMatch(stored, /Alexa|555|\$100|drivers|Test St/);
  });

  test("canonical received time and batch validation", () => {
    assert.equal(canonicalReceivedAt("2026-12-17T02:57:02Z"), "2026-12-17T02:57:02.000Z");
    assert.equal(canonicalReceivedAt("2026-12-16T21:57:02-05:00"), "2026-12-17T02:57:02.000Z");
    assert.equal(canonicalReceivedAt("Wed, 16 Dec"), null);
    assert.equal(parseEmailBatch({ emails: [] }).ok, false);
    assert.equal(parseEmailBatch({ emails: new Array(26).fill({}) }).ok, false);
    assert.equal(parseEmailBatch({ emails: [{ message_id: "a", received_at: "2026-12-16T00:00:00Z", from: "f", subject: "s" }] }).ok, false);
    assert.equal(parseEmailBatch({ emails: [{ message_id: "a", received_at: "2026-12-16T00:00:00Z", from: "f", subject: "s", body: "b" }] }).ok, true);
  });
});

const TOKEN = "t".repeat(40);
const READ_TOKEN = "r".repeat(40);

function teamEnv(db: MemoryD1) {
  return devEnv(PANAMERICA, {
    DB: db,
    PORTAL_TEAM_TOKEN: TOKEN,
    PORTAL_TEAM_READ_TOKEN: READ_TOKEN,
    PORTAL_TEAM_EXPENSE_TOKEN: "e".repeat(40),
  });
}

function teamRequest(method: string, path: string, token: string, body?: unknown) {
  return new Request("http://127.0.0.1/api/portal/team" + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      "x-agent-name": "Forge test",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function wire(e: ReturnType<typeof turoBooked>) {
  return { message_id: e.messageId, received_at: e.receivedAt, from: e.from, subject: e.subject, body: e.body };
}

describe("team route /fleet-availability", () => {
  test("full token ingests; read token may only GET; expense token refused; pre-migration 409", async () => {
    resetTeamRateLimit();
    const db = createMemoryD1();
    const env = teamEnv(db);
    const email = wire(turoBooked("Toyota Corolla 2024", "12/23/26 10:00 am", "1/6/27 10:00 am", "70000030"));

    const post = await handlePortal(teamRequest("POST", "/fleet-availability/emails", TOKEN, { emails: [email] }), env);
    assert.equal(post.status, 200, await post.clone().text());
    const body = (await post.json()) as { results: Record<string, unknown>[]; counts: Record<string, number> };
    assert.equal(body.results[0].outcome, "inserted");
    assert.equal(body.results[0].fleet_slug, "corolla-2024");
    assert.doesNotMatch(JSON.stringify(body), /Alexa|555|\$/);

    const readPost = await handlePortal(teamRequest("POST", "/fleet-availability/emails", READ_TOKEN, { emails: [email] }), env);
    assert.equal(readPost.status, 403);
    const readGet = await handlePortal(teamRequest("GET", "/fleet-availability/bookings", READ_TOKEN), env);
    assert.equal(readGet.status, 200);
    const listed = (await readGet.json()) as { bookings: { fleet_slug: string }[] };
    assert.equal(listed.bookings[0].fleet_slug, "corolla-2024");
    const expense = await handlePortal(teamRequest("GET", "/fleet-availability/bookings", "e".repeat(40)), env);
    assert.equal(expense.status, 403);

    const old = createMemoryD1({ through: "0038" });
    const pending = await handlePortal(teamRequest("POST", "/fleet-availability/emails", TOKEN, { emails: [email] }), teamEnv(old));
    assert.equal(pending.status, 409);
    assert.deepEqual(await pending.json(), { error: "conflict", reason: "migration_pending" });
  });
});

describe("public endpoint with synced bookings", () => {
  const now = new Date("2026-12-16T15:00:00Z");
  const url = "https://www.example.test/api/public/fleet-availability";

  async function seedCars(db: MemoryD1) {
    for (let id = 1; id <= 7; id += 1) {
      await db
        .prepare(
          "INSERT OR IGNORE INTO cars (id, owner_id, year, make, model, color, license_plate, vin) VALUES (?, 1, 2024, 'Testmake', 'Testmodel', 'White', ?, ?)",
        )
        .bind(id, "QA-PLATE-" + id, "QAVIN00000000000" + id)
        .run();
    }
  }

  test("booked email rows block; cancelled email rows override a stale trip; only tracked slugs listed", async () => {
    const db = createMemoryD1();
    await seedCars(db);
    // Stale CSV trip on the 2024 Corolla (car 3) that email later cancelled.
    await db
      .prepare(
        "INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents) VALUES (3, 'turo', '70000041', '2026-12-18', '2026-12-19', 'Booked', 1, 100)",
      )
      .run();
    await ingestAvailabilityEmails(
      db,
      [
        turoBooked("Toyota Corolla 2024", "12/23/26 10:00 am", "1/6/27 10:00 am", "70000040", { receivedAt: "2026-12-15T00:00:00Z" }),
        turoCancelled("Toyota Corolla 2024", "12/18/26 3:00 PM", "12/19/26 3:00 PM", "70000041", { byTuro: true }),
        wheelbaseBooked("2016 Kia Rio", "December 20, 2026", "December 22, 2026", "18000040"),
      ],
      "t",
    );
    const res = await handleFleetAvailability(new Request(url), { DB: db }, now);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { cars: { slug: string; unavailable: { start: string; end: string }[] }[] };
    assert.deepEqual(body.cars.map((c) => c.slug).sort(), [...TRACKED].sort());
    const get = (slug: string) => body.cars.find((c) => c.slug === slug)?.unavailable;
    assert.deepEqual(get("corolla-2024"), [{ start: "2026-12-23", end: "2027-01-06" }]);
    assert.deepEqual(get("rio-2016"), [{ start: "2026-12-20", end: "2026-12-22" }]);
    assert.deepEqual(get("corolla-2022"), []);
    for (const slug of PARTNER) assert.equal(get(slug), undefined, slug + " never listed");
    assert.doesNotMatch(JSON.stringify(body), /turo|wheelbase|7000|1800|status|booked/i);
  });

  test("pre-migration (no 0039 table): trips + maintenance only, never a 500", async () => {
    const db = createMemoryD1({ through: "0038" });
    await seedCars(db);
    await db
      .prepare(
        "INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents) VALUES (2, 'turo', 'x1', '2026-12-20', '2026-12-21', 'Booked', 1, 100)",
      )
      .run();
    const res = await handleFleetAvailability(new Request(url), { DB: db }, now);
    assert.equal(res.status, 200);
    const body = await loadFleetAvailability(db, "2026-12-16");
    assert.deepEqual(body.cars.find((c) => c.slug === "corolla-2022")?.unavailable, [{ start: "2026-12-20", end: "2026-12-21" }]);
  });

  test("buildFleetAvailability ignores booked rows for untracked slugs and malformed dates", () => {
    const body = buildFleetAvailability({
      today: "2026-12-16",
      trips: [],
      doNotRentCarIds: [],
      bookings: [
        { fleet_slug: "k4-2025", source: "turo", external_id: "1", start_date: "2026-12-20", end_date: "2026-12-21", status: "booked" },
        { fleet_slug: "soul-2014", source: "turo", external_id: "2", start_date: "bad", end_date: "2026-12-21", status: "booked" },
        { fleet_slug: "soul-2014", source: "turo", external_id: "3", start_date: "2026-12-24", end_date: "2026-12-25", status: "cancelled" },
      ],
    });
    assert.equal(body.cars.some((c) => c.slug === "k4-2025"), false);
    assert.deepEqual(body.cars.find((c) => c.slug === "soul-2014")?.unavailable, []);
  });
});
