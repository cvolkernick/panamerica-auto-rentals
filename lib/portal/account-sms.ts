/**
 * Self-service phone and SMS consent for every signed-in portal account (owners row).
 *
 *   GET  /api/portal/account/sms           this account's phone and consent
 *   PUT  /api/portal/account/sms           { phone?, smsOptIn? }
 *   POST /api/portal/account/sms/opt-out   one-click opt-out
 *
 * Session + CSRF on writes (the handler). The account is always the session's, never a body id.
 * Consent defaults off, is never implied by saving a phone, and needs a valid saved phone.
 * Changing or clearing the phone resets consent to off. Source is always 'portal'.
 *
 * Reads are defensive: before migration 0056, available is false and writes answer 409.
 */
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { parsePhone } from "./phone";
import { SMS_CONSENT_SOURCE, SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from "./sms-consent";

export { SMS_CONSENT_SOURCE, SMS_CONSENT_TEXT, SMS_CONSENT_VERSION };

export const ACCOUNT_SMS_PATH = "/api/portal/account/sms";
export const ACCOUNT_SMS_OPT_OUT_PATH = "/api/portal/account/sms/opt-out";

export type AccountSmsView = {
  available: boolean;
  phone: string | null;
  smsOptIn: boolean;
  smsOptInAt: string | null;
  smsOptOutAt: string | null;
  smsConsentVersion: string | null;
  smsConsentSource: string | null;
  consentText: string;
  consentVersion: string;
};

export type AccountSmsAdminView = {
  phone: string | null;
  smsOptIn: boolean;
  smsOptInAt: string | null;
  smsOptOutAt: string | null;
  smsConsentVersion: string | null;
  smsConsentSource: string | null;
};

const UNAVAILABLE: AccountSmsView = {
  available: false,
  phone: null,
  smsOptIn: false,
  smsOptInAt: null,
  smsOptOutAt: null,
  smsConsentVersion: null,
  smsConsentSource: null,
  consentText: SMS_CONSENT_TEXT,
  consentVersion: SMS_CONSENT_VERSION,
};

const EMPTY_ADMIN: AccountSmsAdminView = {
  phone: null,
  smsOptIn: false,
  smsOptInAt: null,
  smsOptOutAt: null,
  smsConsentVersion: null,
  smsConsentSource: null,
};

type SmsRow = {
  phone: string | null;
  sms_opt_in: number | null;
  sms_opt_in_at: string | null;
  sms_opt_out_at: string | null;
  sms_consent_version: string | null;
  sms_consent_source: string | null;
};

export function isMissingAccountSmsSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(no such column:?\s*(\w+\.)?(phone|sms_opt_in|sms_opt_in_at|sms_opt_out_at|sms_consent_version|sms_consent_source)|has no column named (phone|sms_opt_in|sms_opt_in_at|sms_opt_out_at|sms_consent_version|sms_consent_source))/i.test(
    message
  );
}

function optedIn(value: number | null | undefined): boolean {
  return Number(value) === 1;
}

function viewFromRow(row: SmsRow | null): AccountSmsView {
  if (!row) return { ...UNAVAILABLE, available: true };
  return {
    available: true,
    phone: row.phone && row.phone.trim() !== "" ? row.phone : null,
    smsOptIn: optedIn(row.sms_opt_in),
    smsOptInAt: row.sms_opt_in_at,
    smsOptOutAt: row.sms_opt_out_at,
    smsConsentVersion: row.sms_consent_version,
    smsConsentSource: row.sms_consent_source,
    consentText: SMS_CONSENT_TEXT,
    consentVersion: SMS_CONSENT_VERSION,
  };
}

export function smsAdminFromRow(row: SmsRow | null | undefined): AccountSmsAdminView {
  if (!row) return { ...EMPTY_ADMIN };
  return {
    phone: row.phone && row.phone.trim() !== "" ? row.phone : null,
    smsOptIn: optedIn(row.sms_opt_in),
    smsOptInAt: row.sms_opt_in_at,
    smsOptOutAt: row.sms_opt_out_at,
    smsConsentVersion: row.sms_consent_version,
    smsConsentSource: row.sms_consent_source,
  };
}

const SMS_COLUMNS =
  "phone, sms_opt_in, sms_opt_in_at, sms_opt_out_at, sms_consent_version, sms_consent_source";

export async function readAccountSms(db: PortalD1, accountId: number): Promise<AccountSmsView> {
  try {
    const row = await db
      .prepare(`SELECT ${SMS_COLUMNS} FROM owners WHERE id = ?`)
      .bind(accountId)
      .first<SmsRow>();
    return viewFromRow(row);
  } catch (error) {
    if (isMissingAccountSmsSchema(error)) return UNAVAILABLE;
    throw error;
  }
}

export async function readAccountSmsAdmin(db: PortalD1, accountId: number): Promise<AccountSmsAdminView> {
  const view = await readAccountSms(db, accountId);
  if (!view.available) return { ...EMPTY_ADMIN };
  return {
    phone: view.phone,
    smsOptIn: view.smsOptIn,
    smsOptInAt: view.smsOptInAt,
    smsOptOutAt: view.smsOptOutAt,
    smsConsentVersion: view.smsConsentVersion,
    smsConsentSource: view.smsConsentSource,
  };
}

/** Phone and consent for every owners row. Empty map before migration 0056. */
export async function listAccountSmsAdmin(db: PortalD1): Promise<Map<number, AccountSmsAdminView>> {
  const out = new Map<number, AccountSmsAdminView>();
  try {
    const rows = (
      await db.prepare(`SELECT id, ${SMS_COLUMNS} FROM owners`).all<SmsRow & { id: number }>()
    ).results;
    for (const row of rows) out.set(Number(row.id), smsAdminFromRow(row));
    return out;
  } catch (error) {
    if (isMissingAccountSmsSchema(error)) return out;
    throw error;
  }
}

export function teamSmsJson(view: AccountSmsAdminView) {
  return {
    phone: view.phone,
    smsOptIn: view.smsOptIn,
    smsOptInAt: view.smsOptInAt,
    smsOptOutAt: view.smsOptOutAt,
    smsConsentVersion: view.smsConsentVersion,
    smsConsentSource: view.smsConsentSource,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowIso(now: Date): string {
  return now.toISOString();
}

export type SaveAccountSmsResult =
  | { ok: true; view: AccountSmsView }
  | { ok: false; reason: "invalid"; fields: Record<string, string> }
  | { ok: false; reason: "not_found" | "migration_pending" };

export async function saveAccountSms(
  db: PortalD1,
  accountId: number,
  body: unknown,
  now = new Date()
): Promise<SaveAccountSmsResult> {
  if (!isRecord(body)) return { ok: false, reason: "invalid", fields: { body: "Expected an object." } };
  const fields: Record<string, string> = {};
  for (const key of Object.keys(body)) {
    if (key !== "phone" && key !== "smsOptIn") fields[key] = "Only phone and SMS consent can be changed here.";
  }
  if (!("phone" in body) && !("smsOptIn" in body)) {
    if (Object.keys(fields).length === 0) fields.body = "Send a phone number, SMS consent, or both.";
    return { ok: false, reason: "invalid", fields };
  }

  let nextPhone: string | null | undefined;
  if ("phone" in body) {
    const parsed = parsePhone(body.phone);
    if (!parsed.ok) fields.phone = parsed.error;
    else nextPhone = parsed.value;
  }

  let nextOptIn: boolean | undefined;
  if ("smsOptIn" in body) {
    if (typeof body.smsOptIn !== "boolean") fields.smsOptIn = "Use true or false.";
    else nextOptIn = body.smsOptIn;
  }
  if (Object.keys(fields).length > 0) return { ok: false, reason: "invalid", fields };

  try {
    const row = await db
      .prepare(`SELECT ${SMS_COLUMNS} FROM owners WHERE id = ?`)
      .bind(accountId)
      .first<SmsRow>();
    if (!row) return { ok: false, reason: "not_found" };

    const currentPhone = row.phone && row.phone.trim() !== "" ? row.phone : null;
    const phone = nextPhone === undefined ? currentPhone : nextPhone;
    const phoneChanged = nextPhone !== undefined && nextPhone !== currentPhone;
    const stamp = nowIso(now);

    let smsOptIn = optedIn(row.sms_opt_in);
    let smsOptInAt = row.sms_opt_in_at;
    let smsOptOutAt = row.sms_opt_out_at;
    let version = row.sms_consent_version;
    let source = row.sms_consent_source;

    if (phoneChanged) {
      if (smsOptIn) smsOptOutAt = stamp;
      smsOptIn = false;
    }

    if (nextOptIn === true) {
      if (phoneChanged) {
        return {
          ok: false,
          reason: "invalid",
          fields: { smsOptIn: "Save the new phone number first, then opt in to text messages." },
        };
      }
      if (!phone) {
        return {
          ok: false,
          reason: "invalid",
          fields: { smsOptIn: "Save a valid phone number before opting in to text messages." },
        };
      }
      if (!smsOptIn) {
        smsOptIn = true;
        smsOptInAt = stamp;
        version = SMS_CONSENT_VERSION;
        source = SMS_CONSENT_SOURCE;
      }
    } else if (nextOptIn === false && smsOptIn) {
      smsOptIn = false;
      smsOptOutAt = stamp;
    }

    await db
      .prepare(
        `UPDATE owners SET phone = ?, sms_opt_in = ?, sms_opt_in_at = ?, sms_opt_out_at = ?, sms_consent_version = ?, sms_consent_source = ? WHERE id = ?`
      )
      .bind(phone, smsOptIn ? 1 : 0, smsOptInAt, smsOptOutAt, version, source, accountId)
      .run();
    return { ok: true, view: await readAccountSms(db, accountId) };
  } catch (error) {
    if (isMissingAccountSmsSchema(error)) return { ok: false, reason: "migration_pending" };
    throw error;
  }
}

export async function optOutAccountSms(db: PortalD1, accountId: number, now = new Date()): Promise<SaveAccountSmsResult> {
  try {
    const row = await db
      .prepare(`SELECT ${SMS_COLUMNS} FROM owners WHERE id = ?`)
      .bind(accountId)
      .first<SmsRow>();
    if (!row) return { ok: false, reason: "not_found" };
    if (optedIn(row.sms_opt_in)) {
      await db
        .prepare(`UPDATE owners SET sms_opt_in = 0, sms_opt_out_at = ? WHERE id = ?`)
        .bind(nowIso(now), accountId)
        .run();
    }
    return { ok: true, view: await readAccountSms(db, accountId) };
  } catch (error) {
    if (isMissingAccountSmsSchema(error)) return { ok: false, reason: "migration_pending" };
    throw error;
  }
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function saveResponse(saved: SaveAccountSmsResult): Response {
  if (saved.ok) return json(saved.view);
  if (saved.reason === "invalid") return validationError(saved.fields);
  if (saved.reason === "not_found") return json({ error: "not_found" }, 404);
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

/** Self-service routes. GET uses readAccountId (view-as); writes always use writeAccountId (the session). */
export async function routeAccountSms(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  readAccountId: number,
  writeAccountId: number
): Promise<Response | null> {
  if (path === ACCOUNT_SMS_PATH) {
    if (method === "GET") return json(await readAccountSms(db, readAccountId));
    if (method === "PUT") {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      return saveResponse(await saveAccountSms(db, writeAccountId, body.value));
    }
    return methodNotAllowed("GET, PUT");
  }
  if (path === ACCOUNT_SMS_OPT_OUT_PATH) {
    if (method !== "POST") return methodNotAllowed("POST");
    return saveResponse(await optOutAccountSms(db, writeAccountId));
  }
  return null;
}
