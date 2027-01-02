/**
 * Team owner profile routes (full team token only):
 *   GET   /api/portal/team/owners        list owner profiles
 *   GET   /api/portal/team/owners/:id    one owner profile
 *   PATCH /api/portal/team/owners/:id    rename an owner ({ name })
 *   POST  /api/portal/team/owners        create an owner (team-create.ts)
 *
 * Profile fields: id, name, email (read-only), createdAt, phone and SMS consent (read-only), plus
 * w9_required and ytd_payouts (cents) so a payout agent can see the W-9 hold. Never password_hash,
 * admin or role flags, public-name settings, payout rows, bank, tax IDs or W-9 form data. The only
 * editable field is name, validated with the same rule as the admin owner PATCH (trimmed, inner
 * whitespace collapsed, 1-120 characters). Any other key in the PATCH body is refused with 400, so
 * email, phone, SMS consent, roles and financial fields cannot be touched here.
 *
 * Scope: only the full team token reaches these routes. Read and expense tokens get 403 owner_profile_scope;
 * the payout and ops payout tokens are refused earlier in authorize() with 403 payout_token_scope, exactly as
 * before. The payout routes under /owners/:id/(fleet-statement|payouts) are untouched.
 *
 * Audit: team_write_log cannot record these writes without a migration (its action CHECK has no owner action
 * and car_id is NOT NULL with a FK to cars), so no log row is written and no schema changes.
 */
import { listAccountSmsAdmin, readAccountSmsAdmin, teamSmsJson } from "./account-sms";
import { getOwnerById, listOwners, type OwnerRow } from "./db";
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { createTeamOwner } from "./team-create";
import { w9TeamFieldsForOwner } from "./w9-gate";

const PROFILE_ROUTE = /^\/owners(?:\/([1-9]\d*))?$/;
const NAME_MAX = 120;

export function isOwnerProfilePath(rest: string): boolean {
  return PROFILE_ROUTE.test(rest);
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

export function ownerProfileJson(row: OwnerRow, sms?: ReturnType<typeof teamSmsJson>) {
  return {
    id: Number(row.id),
    name: row.name,
    email: row.email.trim().toLowerCase(),
    createdAt: row.created_at,
    ...(sms ?? {
      phone: null,
      smsOptIn: false,
      smsOptInAt: null,
      smsOptOutAt: null,
      smsConsentVersion: null,
      smsConsentSource: null,
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Same normalization and limits as cleanText() in validate.ts for the admin owner name. */
export function parseOwnerProfilePatch(body: unknown): { ok: true; name: string } | { ok: false; fields: Record<string, string> } {
  if (!isRecord(body)) return { ok: false, fields: { body: "Expected an object." } };
  const fields: Record<string, string> = {};
  for (const key of Object.keys(body)) {
    if (key !== "name") fields[key] = "Only name can be changed here.";
  }
  if (!("name" in body)) {
    if (Object.keys(fields).length === 0) fields.body = "Nothing to update. Send { name }.";
    return { ok: false, fields };
  }
  let name: string | undefined;
  if (typeof body.name !== "string") {
    fields.name = "Enter text.";
  } else {
    const text = body.name.trim().replace(/\s+/g, " ");
    if (/[\u0000-\u001F]/.test(text) || text.length < 1 || text.length > NAME_MAX) {
      fields.name = `Use 1 to ${NAME_MAX} characters.`;
    } else {
      name = text;
    }
  }
  if (Object.keys(fields).length > 0 || name === undefined) return { ok: false, fields };
  return { ok: true, name };
}

export async function handleTeamOwnerProfiles(
  request: Request,
  db: PortalD1,
  rest: string,
  method: string
): Promise<Response> {
  const match = PROFILE_ROUTE.exec(rest);
  if (!match) return notFound();
  if (match[1] === undefined) {
    if (method === "POST") return createTeamOwner(request, db);
    if (method !== "GET") return methodNotAllowed("GET, POST");
    const [owners, sms] = await Promise.all([listOwners(db), listAccountSmsAdmin(db)]);
    const rows = [];
    for (const row of owners) {
      rows.push({
        ...ownerProfileJson(
          row,
          teamSmsJson(
            sms.get(Number(row.id)) ?? {
              phone: null,
              smsOptIn: false,
              smsOptInAt: null,
              smsOptOutAt: null,
              smsConsentVersion: null,
              smsConsentSource: null,
            }
          )
        ),
        ...(await w9TeamFieldsForOwner(db, Number(row.id))),
      });
    }
    return json({ owners: rows });
  }
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id)) return notFound();
  if (method === "GET") {
    const row = await getOwnerById(db, id);
    if (!row) return notFound();
    return json({
      owner: {
        ...ownerProfileJson(row, teamSmsJson(await readAccountSmsAdmin(db, id))),
        ...(await w9TeamFieldsForOwner(db, id)),
      },
    });
  }
  if (method === "PATCH") {
    const existing = await getOwnerById(db, id);
    if (!existing) return notFound();
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseOwnerProfilePatch(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    await db.prepare(`UPDATE owners SET name = ? WHERE id = ?`).bind(parsed.name, id).run();
    const row = await getOwnerById(db, id);
    if (!row) return notFound();
    return json({ owner: ownerProfileJson(row, teamSmsJson(await readAccountSmsAdmin(db, id))) });
  }
  return methodNotAllowed("GET, PATCH");
}
