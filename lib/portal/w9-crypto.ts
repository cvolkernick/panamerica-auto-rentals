/**
 * AES-256-GCM for W-9 payloads (docs/w9.md). Web Crypto only, so it runs the same in the Pages
 * Worker and in node tests.
 *
 * Key: the W9_ENCRYPTION_KEY Pages secret, 32 random bytes as base64 or base64url. It is separate
 * from PORTAL_PEPPER. A missing or malformed key returns null and every caller fails closed:
 * nothing is saved and nothing is decrypted. There is no plaintext fallback.
 *
 * Each record gets a fresh 96-bit IV. The account id and key version are bound as additional
 * authenticated data, so a ciphertext copied onto another account's row does not decrypt.
 */
import { base64UrlDecode, base64UrlEncode } from "./codec";

export const W9_KEY_VERSION = 1;

function buf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export async function importW9Key(raw: string | undefined): Promise<CryptoKey | null> {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  if (!normalized) return null;
  const bytes = base64UrlDecode(normalized);
  if (!bytes || bytes.length !== 32) return null;
  return crypto.subtle.importKey("raw", buf(bytes), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function aad(accountId: number, keyVersion: number): Uint8Array {
  return new TextEncoder().encode(`panamerica-w9:v${keyVersion}:account:${accountId}`);
}

export async function encryptW9(
  key: CryptoKey,
  accountId: number,
  plaintext: string
): Promise<{ iv: string; ciphertext: string; keyVersion: number }> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad(accountId, W9_KEY_VERSION)) },
    key,
    buf(new TextEncoder().encode(plaintext))
  );
  return { iv: base64UrlEncode(iv), ciphertext: base64UrlEncode(new Uint8Array(sealed)), keyVersion: W9_KEY_VERSION };
}

/** Returns null when the IV or ciphertext is malformed or authentication fails. */
export async function decryptW9(
  key: CryptoKey,
  accountId: number,
  keyVersion: number,
  iv: string,
  ciphertext: string
): Promise<string | null> {
  const ivBytes = base64UrlDecode(iv);
  const data = base64UrlDecode(ciphertext);
  if (!ivBytes || ivBytes.length !== 12 || !data) return null;
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: buf(ivBytes), additionalData: buf(aad(accountId, keyVersion)) },
      key,
      buf(data)
    );
    return new TextDecoder().decode(opened);
  } catch {
    return null;
  }
}
