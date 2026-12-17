/**
 * Sanitized Turo and Wheelbase host emails, modeled on the real panamerica.cars layouts (2026-12-16). Every name,
 * phone number, profile link and reservation id here is fictional. Never paste a real email into this file.
 */
import type { RawAvailabilityEmail } from "../../lib/public/availability-email";

const TURO_FROM = "Turo <noreply@mail.turo.com>";
const WB_FROM = (id: string, name: string) => name + " <" + id + "-qa0test0mailbox-bookings@reply.outdoorsy.co>";

function turoBlock(car: string, by: "booked" | "requested", start: string, end: string, id: string, earn = true) {
  return [
    "    " + car,
    "            " + by + " by Alexa",
    "            Trip start: " + start,
    "        Trip end: " + end,
    earn ? "            You earn: $100.00" : "",
    earn ? "        Mileage included: 400 miles    " : "",
    "            Alexa",
    earn ? "                    (555) 010-0000" : "",
    "            Reservation ID #" + id,
    "View Alexa’s profile: https://turo.com/us/en/drivers/1000001",
    "Send Alexa a message: https://turo.com/reservation/" + id,
    "Have a question? Visit the Turo Help Center for answers to common questions and concerns: https://turo.com/help",
  ].join("\n");
}

export function turoBooked(
  car: string,
  start: string,
  end: string,
  id: string,
  opts: { messageId?: string; receivedAt?: string; subjectCar?: string; cohost?: boolean } = {},
): RawAvailabilityEmail {
  const subjectCar = opts.subjectCar ?? car.replace(/\s+\d{4}$/, "");
  return {
    messageId: opts.messageId ?? "msg-turo-booked-" + id,
    receivedAt: opts.receivedAt ?? "2026-12-16T12:00:00Z",
    from: TURO_FROM,
    subject: (opts.cohost ? "(Mike’s vehicle) - " : "") + "Alexa’s trip with your " + subjectCar + " is booked!",
    body:
      " \nAlexa’s trip is booked.\n    Cha-ching! Alexa’s trip with your " + subjectCar +
      " is booked from Thursday, December 17, 2026, 4:00 PM to Sunday, December 20, 2026, 6:00 PM.\nYou’ll earn $100.00.\n" +
      "    Please contact Alexa to coordinate details if needed.\n" + turoBlock(car, "booked", start, end, id),
  };
}

export function turoChanged(
  car: string,
  start: string,
  end: string,
  id: string,
  opts: { messageId?: string; receivedAt?: string } = {},
): RawAvailabilityEmail {
  const subjectCar = car.replace(/\s+\d{4}$/, "");
  return {
    messageId: opts.messageId ?? "msg-turo-changed-" + id,
    receivedAt: opts.receivedAt ?? "2026-12-16T13:00:00Z",
    from: TURO_FROM,
    subject: "Alexa has changed their trip with your " + subjectCar + " (" + id + ")",
    body:
      " \nAlexa has changed their trip\nHere’s what Alexa changed:\n-\n    New trip start on Fri, Dec 11 4:00 PM\n-\n" +
      "    New trip end on Sun, Dec 13 4:00 PM\n    Your earnings won’t change.\n        I need more time\n" +
      "            Reply https://turo.com/us/en/reservation/" + id + "/messages\n" + turoBlock(car, "booked", start, end, id),
  };
}

export function turoCancelled(
  car: string,
  start: string,
  end: string,
  id: string,
  opts: { messageId?: string; receivedAt?: string; byTuro?: boolean } = {},
): RawAvailabilityEmail {
  const subjectCar = car.replace(/\s+\d{4}$/, "");
  return {
    messageId: opts.messageId ?? "msg-turo-cancel-" + id,
    receivedAt: opts.receivedAt ?? "2026-12-16T14:00:00Z",
    from: TURO_FROM,
    subject: opts.byTuro
      ? "Turo has canceled Alexa’s trip with your " + subjectCar
      : "Alexa has canceled their trip with your " + subjectCar,
    body:
      " \nAlexa has canceled their trip\nAlexa has canceled this trip with your " + subjectCar +
      "\nWe’re sorry things didn’t work out. Please see our cancellation policy <https://turo.com/policies/cancellation> for more details.\n" +
      turoBlock(car, "requested", start, end, id, false),
  };
}

export function turoMessage(car: string): RawAvailabilityEmail {
  return {
    messageId: "msg-turo-message",
    receivedAt: "2026-12-16T15:00:00Z",
    from: TURO_FROM,
    subject: "(Mike’s vehicle) - Alexa has sent you a message about your " + car,
    body: "Alexa sent you a message. Trip start: 12/20/26 10:00 AM Trip end: 12/22/26 10:00 AM Reservation ID #99999999",
  };
}

function wheelbaseBody(id: string, car: string, pickup: string, ret: string, headline: string) {
  return [
    " 96",
    "Outdoorsy",
    "Your Booking: #" + id + "\t",
    headline + "\t",
    " (http://email.reply.outdoorsy.co/c/qa-tracking-link)",
    "                                                        Booking Details\t",
    "                                                            Reservation #",
    id,
    "                                                            Vehicle Info",
    "                                                        " + car + "\t",
    "                                                        Car ",
    "                                                        Total: $150.00",
    "                                                        Security Deposit: $0.00",
    "                                                        Trip Details\t",
    "                                                            Pickup at 12:00 PM on",
    pickup,
    "                                                            Return at 12:00 PM on",
    ret,
    "                                                            Pickup Address",
    "                                                                100 Test St",
  ].join("\n");
}

export function wheelbaseBooked(
  car: string,
  pickup: string,
  ret: string,
  id: string,
  opts: { messageId?: string; receivedAt?: string } = {},
): RawAvailabilityEmail {
  return {
    messageId: opts.messageId ?? "msg-wb-booked-" + id,
    receivedAt: opts.receivedAt ?? "2026-12-11T01:53:39Z",
    from: WB_FROM(id, "Alexa"),
    subject: "Alexa has completed their reservation",
    body: wheelbaseBody(id, car, pickup, ret, "Alexa has reserved your vehicle"),
  };
}

export function wheelbaseRequest(car: string, pickup: string, ret: string, id: string): RawAvailabilityEmail {
  return {
    messageId: "msg-wb-request-" + id,
    receivedAt: "2026-12-08T22:21:38Z",
    from: WB_FROM(id, "Alexa"),
    subject: "Alexa wants to rent " + car,
    body: wheelbaseBody(id, car, pickup, ret, "You’ve got a new reservation request"),
  };
}

export function wheelbaseChanged(
  car: string,
  pickup: string,
  ret: string,
  id: string,
  opts: { messageId?: string; receivedAt?: string } = {},
): RawAvailabilityEmail {
  return {
    messageId: opts.messageId ?? "msg-wb-changed-" + id,
    receivedAt: opts.receivedAt ?? "2026-12-12T09:00:00Z",
    from: WB_FROM(id, "Outdoorsy"),
    subject: "Alexa has changed the dates of their reservation",
    body: wheelbaseBody(id, car, pickup, ret, "Your reservation dates were updated"),
  };
}

export function wheelbaseCancelled(
  id: string,
  opts: { messageId?: string; receivedAt?: string; car?: string; pickup?: string; ret?: string } = {},
): RawAvailabilityEmail {
  return {
    messageId: opts.messageId ?? "msg-wb-cancel-" + id,
    receivedAt: opts.receivedAt ?? "2026-12-13T09:00:00Z",
    from: WB_FROM(id, "Outdoorsy"),
    subject: "Reservation #" + id + " has been canceled",
    body:
      opts.car && opts.pickup && opts.ret
        ? wheelbaseBody(id, opts.car, opts.pickup, opts.ret, "This reservation was canceled")
        : "Outdoorsy\nYour Booking: #" + id + "\nThis reservation was canceled by the renter.",
  };
}

export function wheelbaseDocumentsSigned(id: string): RawAvailabilityEmail {
  return {
    messageId: "msg-wb-docs-" + id,
    receivedAt: "2026-12-14T14:12:56Z",
    from: WB_FROM(id, "Outdoorsy"),
    subject: "Completed: Documents signed for Reservation " + id + " on December 14",
    body: "Your Booking: #" + id + " Here's your signed receipt! Alexa has electronically signed your document for 2016 Kia Rio on December 14.",
  };
}
