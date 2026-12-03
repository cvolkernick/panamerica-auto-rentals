/**
 * W-9 storage (migration 0015, docs/w9.md). Only ciphertext, IV, tin_type, tin_last4 and dates
 * reach D1. Reads tolerate the table being absent (before 0015) and report migration_pending.
 */
import type { PortalD1 } from "./d1";
import { decryptW9, encryptW9 } from "./w9-crypto";
import { maskTin, type W9Payload, type W9SelfJson, type W9TinType } from "./w9";

export type W9Row = {
  account_id: number;
  key_version: number;
  payload_iv: string;
  payload_ciphertext: string;
  tin_type: W9TinType;
  tin_last4: string;
  submitted_at: string;
  updated_at: string;
};

export type W9StatusRow = Pick<W9Row, "account_id" | "tin_type" | "tin_last4" | "submitted_at" | "updated_at">;

export function isMissingW9Table(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(\w+\.)?w9_forms/i.test(message);
}

export async function getW9Row(db: PortalD1, accountId: number): Promise<W9Row | null | "migration_pending"> {
  try {
    return await db
      .prepare(
        `SELECT account_id, key_version, payload_iv, payload_ciphertext, tin_type, tin_last4, submitted_at, updated_at
         FROM w9_forms WHERE account_id = ?`
      )
      .bind(accountId)
      .first<W9Row>();
  } catch (error) {
    if (isMissingW9Table(error)) return "migration_pending";
    throw error;
  }
}

/** Status for every account with a W-9. Never selects the ciphertext. */
export async function listW9Status(db: PortalD1): Promise<Map<number, W9StatusRow> | "migration_pending"> {
  try {
    const result = await db
      .prepare(`SELECT account_id, tin_type, tin_last4, submitted_at, updated_at FROM w9_forms`)
      .bind()
      .all<W9StatusRow>();
    return new Map(result.results.map((row) => [Number(row.account_id), row]));
  } catch (error) {
    if (isMissingW9Table(error)) return "migration_pending";
    throw error;
  }
}

/** Encrypts and upserts. submitted_at keeps the first submission; updated_at moves on replace. */
export async function saveW9(
  db: PortalD1,
  key: CryptoKey,
  accountId: number,
  payload: W9Payload,
  nowIso: string
): Promise<"ok" | "migration_pending"> {
  const sealed = await encryptW9(key, accountId, JSON.stringify(payload));
  try {
    await db
      .prepare(
        `INSERT INTO w9_forms (account_id, key_version, payload_iv, payload_ciphertext, tin_type, tin_last4, submitted_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id) DO UPDATE SET
           key_version = excluded.key_version,
           payload_iv = excluded.payload_iv,
           payload_ciphertext = excluded.payload_ciphertext,
           tin_type = excluded.tin_type,
           tin_last4 = excluded.tin_last4,
           updated_at = excluded.updated_at`
      )
      .bind(
        accountId,
        sealed.keyVersion,
        sealed.iv,
        sealed.ciphertext,
        payload.tinType,
        payload.tin.slice(-4),
        nowIso,
        nowIso
      )
      .run();
    return "ok";
  } catch (error) {
    if (isMissingW9Table(error)) return "migration_pending";
    throw error;
  }
}

/** Decrypts one row. Returns null when the ciphertext does not open (wrong key or tampered). */
export async function openW9(key: CryptoKey, row: W9Row): Promise<W9Payload | null> {
  const plaintext = await decryptW9(
    key,
    Number(row.account_id),
    Number(row.key_version),
    row.payload_iv,
    row.payload_ciphertext
  );
  if (plaintext === null) return null;
  try {
    return JSON.parse(plaintext) as W9Payload;
  } catch {
    return null;
  }
}

export function w9SelfJson(row: W9Row, payload: W9Payload): W9SelfJson {
  const { tin: _tin, ...rest } = payload;
  void _tin;
  return {
    ...rest,
    tinType: row.tin_type,
    tinLast4: row.tin_last4,
    tinMasked: maskTin(row.tin_type, row.tin_last4),
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
  };
}
