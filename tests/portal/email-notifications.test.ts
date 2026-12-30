import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import {
  dispatchNotification,
  registerNotificationTemplate,
  renderNotification,
  resolveEmailTransport,
  ResendTransport,
  setEmailTransportOverride,
  unregisterNotificationTemplate,
  type EmailMessage,
  type EmailSendResult,
  type EmailTransport,
} from "../../lib/portal/notifications";
import type { MaintenanceItemJson } from "../../lib/portal/types";
import { adminEnv, portalEnv, seedCar, seedManager, seedOwner } from "./maintenance-fixture";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";

class MockTransport implements EmailTransport {
  readonly name = "mock";
  readonly configured: boolean;
  sent: EmailMessage[] = [];
  constructor(private readonly mode: "ok" | "throw" | "fail" | "unconfigured" = "ok") {
    this.configured = mode !== "unconfigured";
  }
  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.mode === "throw") throw new Error("provider exploded");
    if (this.mode === "fail") return { ok: false, skipped: false, error: "resend_http_500" };
    if (this.mode === "unconfigured") return { ok: false, skipped: true, error: "email_not_configured" };
    this.sent.push(message);
    return { ok: true, id: "mock-" + this.sent.length };
  }
}

async function call(env: PortalEnv, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await handlePortal(
    new Request("http://localhost" + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

type World = {
  db: MemoryD1;
  ownerId: number;
  carId: number;
  managerId: number;
  admin: PortalEnv;
  owner: PortalEnv;
  manager: PortalEnv;
};

async function world(): Promise<World> {
  const db = createMemoryD1();
  const ownerId = await seedOwner(db, "Olive Owner", "olive@example.com", 0);
  const carId = await seedCar(db, "NTF-1", "1TSTCAR0000000901", ownerId);
  const mgr = await seedManager(db, "Manny Manager", "manny@example.com");
  await assignManager(db, carId, mgr.id);
  await seedOwner(db, "Second Admin", "admin2@example.com", 1);
  return {
    db,
    ownerId,
    carId,
    managerId: mgr.id,
    admin: adminEnv(db),
    owner: portalEnv(db, "olive@example.com"),
    manager: portalEnv(db, "manny@example.com"),
  };
}

async function assignManager(db: MemoryD1, carId: number, managerId: number) {
  await db
    .prepare("INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, '2026-01-01', 1)")
    .bind(carId, managerId)
    .run();
}

async function createQuoted(w: World, estimateCents: number, title = "Front brakes"): Promise<MaintenanceItemJson> {
  const res = await call(w.manager, "POST", "/api/portal/manager/cars/" + w.carId + "/maintenance", {
    title,
    description: "Pads worn to 2mm.",
    category: "brakes",
    status: "quoted",
    estimateCents,
  });
  assert.equal(res.status, 201);
  return res.data?.item as MaintenanceItemJson;
}

afterEach(() => setEmailTransportOverride(null));

describe("Generalized Email Notifications", () => {
  test("transport selection: unconfigured without RESEND_API_KEY/EMAIL_FROM, Resend when both set", () => {
    assert.equal(resolveEmailTransport({}).configured, false);
    assert.equal(resolveEmailTransport({ RESEND_API_KEY: "re_test" }).configured, false);
    assert.equal(resolveEmailTransport({ EMAIL_FROM: "Portal <noreply@example.com>" }).configured, false);
    const tr = resolveEmailTransport({ RESEND_API_KEY: "re_test", EMAIL_FROM: "Portal <noreply@example.com>" });
    assert.equal(tr.name, "resend");
    assert.equal(tr.configured, true);
  });

  test("Resend transport posts to the Resend API and maps failures without throwing", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const ok = new ResendTransport("re_test", "Portal <noreply@example.com>", null, async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
    });
    const r = await ok.send({ to: "a@example.com", subject: "S", text: "T", html: "<p>T</p>" });
    assert.deepEqual(r, { ok: true, id: "email_1" });
    assert.equal(calls[0].url, "https://api.resend.com/emails");
    const body = JSON.parse(String(calls[0].init.body));
    assert.deepEqual(body.to, ["a@example.com"]);
    assert.equal(body.from, "Portal <noreply@example.com>");

    const bad = new ResendTransport("re_test", "x@example.com", null, async () => new Response("no", { status: 422 }));
    assert.deepEqual(await bad.send({ to: "a@example.com", subject: "S", text: "T", html: "" }), {
      ok: false,
      skipped: false,
      error: "resend_http_422",
    });
    const down = new ResendTransport("re_test", "x@example.com", null, async () => {
      throw new TypeError("network");
    });
    assert.equal((await down.send({ to: "a@example.com", subject: "S", text: "T", html: "" })).ok, false);
  });

  test("owner_approval_requested emails the car owner on create above threshold, not on unrelated edits", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await world();

    const small = await createQuoted(w, 10000, "Wiper blades");
    assert.equal(small.ownerApprovalStatus, "pending_admin");
    assert.equal(mock.sent.filter((m) => m.to === "olive@example.com").length, 0);
    mock.sent = [];

    const item = await createQuoted(w, 45000);
    assert.equal(item.ownerApprovalStatus, "pending_owner");
    assert.equal(mock.sent.length, 1);
    const mail = mock.sent[0];
    assert.equal(mail.to, "olive@example.com");
    assert.equal(mail.subject, "Approval needed: Front brakes for 2024 Tesla Model 3 (NTF-1)");
    assert.match(mail.text, /Car: 2024 Tesla Model 3 \(NTF-1\)/);
    assert.match(mail.text, /Item: Front brakes/);
    assert.match(mail.text, /Description: Pads worn to 2mm\./);
    assert.match(mail.text, /Estimate: \$450\.00/);
    assert.match(mail.text, /https:\/\/www\.panamericafleet\.com\/owner\/approvals\//);
    assert.match(mail.html, /owner\/approvals/);

    const edited = await call(w.manager, "PATCH", "/api/portal/manager/maintenance/" + item.id, {
      expectedVersion: item.version,
      vendor: "Brake Shop",
    });
    assert.equal(edited.status, 200);
    assert.equal((edited.data?.item as MaintenanceItemJson).ownerApprovalStatus, "pending_owner");
    assert.equal(mock.sent.length, 1);

    const raised = await call(w.manager, "PATCH", "/api/portal/manager/maintenance/" + item.id, {
      expectedVersion: (edited.data?.item as MaintenanceItemJson).version,
      estimateCents: 47000,
    });
    assert.equal(raised.status, 200);
    // Changing an estimate creates a new revision and re-notifies the owner.
    assert.equal(mock.sent.length, 2);

    const up = await call(w.manager, "PATCH", "/api/portal/manager/maintenance/" + small.id, {
      expectedVersion: small.version,
      estimateCents: 52000,
    });
    assert.equal(up.status, 200);
    assert.equal((up.data?.item as MaintenanceItemJson).ownerApprovalStatus, "pending_owner");
    assert.equal(mock.sent.length, 3);
    assert.equal(mock.sent[2].to, "olive@example.com");
    assert.match(mock.sent[2].subject, /Wiper blades/);
  });

  test("admin-created items also notify the owner", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await world();
    const res = await call(w.admin, "POST", "/api/portal/admin/cars/" + w.carId + "/maintenance", {
      title: "Transmission service",
      category: "other",
      status: "quoted",
      estimateCents: 90000,
    });
    assert.equal(res.status, 201);
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].to, "olive@example.com");
  });

  test("owner_declined emails the assigned manager and admins with the decline reason; re-request notifies owner again", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await world();
    const item = await createQuoted(w, 45000);
    assert.equal(item.assignedManagerId, w.managerId);
    mock.sent = [];

    const declined = await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/decline", {
      revision: 1,
      reason: "Too expensive, get a second quote",
    });
    assert.equal(declined.status, 200);
    const tos = mock.sent.map((m) => m.to).sort();
    assert.deepEqual(tos, ["admin2@example.com", "manny@example.com", "panamerica.cars@gmail.com"]);
    for (const m of mock.sent) {
      assert.equal(m.subject, "Owner declined: Front brakes for 2024 Tesla Model 3 (NTF-1)");
      assert.match(m.text, /Decline reason: Too expensive, get a second quote/);
      assert.match(m.html, /Too expensive, get a second quote/);
      assert.match(m.text, /Estimate: \$450\.00/);
    }

    const again = await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/decline", {
      revision: 1,
      reason: "again",
    });
    assert.equal(again.status, 409);
    assert.equal(mock.sent.length, 3);

    const current = await call(w.admin, "GET", "/api/portal/admin/maintenance/" + item.id);
    const version = ((current.data?.item ?? current.data) as MaintenanceItemJson).version;
    const revised = await call(w.manager, "PATCH", "/api/portal/manager/maintenance/" + item.id, {
      expectedVersion: version,
      estimateCents: 38000,
    });
    assert.equal(revised.status, 200);
    assert.equal((revised.data?.item as MaintenanceItemJson).ownerApprovalStatus, "pending_owner");
    assert.equal(mock.sent.length, 4);
    assert.equal(mock.sent[3].to, "olive@example.com");
    assert.match(mock.sent[3].text, /Estimate: \$380\.00/);
  });

  test("owner_declined escapes HTML in the decline reason", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await world();
    const item = await createQuoted(w, 45000);
    mock.sent = [];
    const declined = await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/decline", {
      revision: 1,
      reason: "<b>no</b> & nope",
    });
    assert.equal(declined.status, 200);
    assert.ok(mock.sent.length >= 1);
    assert.match(mock.sent[0].html, /&lt;b&gt;no&lt;\/b&gt; &amp; nope/);
  });

  test("admin approve emails the assigned manager once", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await world();
    const item = await createQuoted(w, 45000);
    const approved = await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/approve", {
      revision: 1,
    });
    assert.equal(approved.status, 200);
    mock.sent = [];

    const goAhead = await call(w.admin, "POST", "/api/portal/admin/maintenance/" + item.id + "/approve", { revision: 1 });
    assert.equal(goAhead.status, 200);
    assert.equal((goAhead.data?.approvalRound as { status: string }).status, "approved");
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].to, "manny@example.com");
    assert.match(mock.sent[0].subject, /Go-ahead approved: Front brakes/);

    const repeat = await call(w.admin, "POST", "/api/portal/admin/maintenance/" + item.id + "/approve", { revision: 1 });
    assert.equal(repeat.status, 409);
    assert.equal(mock.sent.length, 1);
  });

  test("admin approve with no assigned manager notifies admins and still succeeds", async () => {
    const mock = new MockTransport();
    setEmailTransportOverride(mock);
    const w = await world();
    const other = await seedCar(w.db, "NTF-2", "1TSTCAR0000000902", w.ownerId);
    const res = await call(w.admin, "POST", "/api/portal/admin/cars/" + other + "/maintenance", {
      title: "Unassigned repair",
      category: "other",
      status: "quoted",
      estimateCents: 60000,
      assignedManagerId: null,
    });
    assert.equal(res.status, 201);
    const item = res.data?.item as MaintenanceItemJson;
    await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/approve", { revision: 1 });
    mock.sent = [];
    const goAhead = await call(w.admin, "POST", "/api/portal/admin/maintenance/" + item.id + "/approve", { revision: 1 });
    assert.equal(goAhead.status, 200);
    assert.ok(mock.sent.every((m) => m.to !== "manny@example.com"));
  });

  test("unconfigured transport (no provider key) degrades gracefully: requests succeed", async () => {
    const w = await world();
    const item = await createQuoted(w, 45000);
    assert.equal(item.ownerApprovalStatus, "pending_owner");
    const declined = await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/decline", {
      revision: 1,
      reason: "Need more detail",
    });
    assert.equal(declined.status, 200);
    const item2 = await createQuoted(w, 46000, "Alternator");
    assert.equal((await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item2.id + "/approve", { revision: 1 })).status, 200);
    const goAhead = await call(w.admin, "POST", "/api/portal/admin/maintenance/" + item2.id + "/approve", { revision: 1 });
    assert.equal(goAhead.status, 200);
  });

  test("transport errors (throw or provider failure) never fail the API request", async () => {
    for (const mode of ["throw", "fail"] as const) {
      setEmailTransportOverride(new MockTransport(mode));
      const w = await world();
      const item = await createQuoted(w, 45000);
      assert.equal(item.ownerApprovalStatus, "pending_owner");
      const declined = await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item.id + "/decline", {
        revision: 1,
        reason: "No thanks",
      });
      assert.equal(declined.status, 200);
      const item2 = await createQuoted(w, 46000, "Alternator");
      assert.equal((await call(w.owner, "POST", "/api/portal/owner/maintenance-approvals/" + item2.id + "/approve", { revision: 1 })).status, 200);
      const goAhead = await call(w.admin, "POST", "/api/portal/admin/maintenance/" + item2.id + "/approve", { revision: 1 });
      assert.equal(goAhead.status, 200);
      assert.equal((goAhead.data?.approvalRound as { status: string }).status, "approved");
    }
  });

  test("a new event type can be added to the pluggable registry and dispatched", async () => {
    const mock = new MockTransport();
    registerNotificationTemplate("test.custom_event", {
      render(p: { name: string }) {
        return { subject: "Hello " + p.name, text: "Body " + p.name, html: "<p>" + p.name + "</p>" };
      },
    });
    try {
      assert.ok(renderNotification("test.custom_event", { name: "World" }));
      const summary = await dispatchNotification(
        {},
        "test.custom_event",
        { name: "World" },
        [
          { email: "one@example.com", name: null, role: "owner" },
          { email: "one@example.com", name: null, role: "owner" },
          { email: "two@example.com", name: null, role: "admin" },
        ],
        { transport: mock }
      );
      assert.equal(summary.sent, 2);
      assert.deepEqual(mock.sent.map((m) => m.to), ["one@example.com", "two@example.com"]);
      assert.equal(mock.sent[0].subject, "Hello World");

      const missing = await dispatchNotification({}, "test.unknown_event", {}, [
        { email: "one@example.com", name: null, role: "owner" },
      ], { transport: mock });
      assert.equal(missing.failed, 1);
    } finally {
      unregisterNotificationTemplate("test.custom_event");
    }
  });
});
