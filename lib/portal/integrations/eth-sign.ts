import { secp256k1 } from "@noble/curves/secp256k1.js";

const TEXT_ENCODER = new TextEncoder();

const RC: readonly bigint[] = [
  BigInt("0x0000000000000001"), BigInt("0x0000000000008082"), BigInt("0x800000000000808a"), BigInt("0x8000000080008000"),
  BigInt("0x000000000000808b"), BigInt("0x0000000080000001"), BigInt("0x8000000080008081"), BigInt("0x8000000000008009"),
  BigInt("0x000000000000008a"), BigInt("0x0000000000000088"), BigInt("0x0000000080008009"), BigInt("0x000000008000000a"),
  BigInt("0x000000008000808b"), BigInt("0x800000000000008b"), BigInt("0x8000000000008089"), BigInt("0x8000000000008003"),
  BigInt("0x8000000000008002"), BigInt("0x8000000000000080"), BigInt("0x000000000000800a"), BigInt("0x800000008000000a"),
  BigInt("0x8000000080008081"), BigInt("0x8000000000008080"), BigInt("0x0000000080000001"), BigInt("0x8000000080008008"),
];

const ROTC = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
  27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const PILN = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
  15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

const MASK64 = BigInt("0xffffffffffffffff");

function rotl64(x: bigint, n: number): bigint {
  const s = BigInt(n);
  return ((x << s) | (x >> (BigInt(64) - s))) & MASK64;
}

function keccakF1600(st: bigint[]): void {
  const bc = new Array<bigint>(5);
  for (let round = 0; round < 24; round += 1) {
    for (let i = 0; i < 5; i += 1) {
      bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    }
    for (let i = 0; i < 5; i += 1) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1);
      for (let j = 0; j < 25; j += 5) st[j + i] ^= t;
    }
    let t = st[1];
    for (let i = 0; i < 24; i += 1) {
      const j = PILN[i];
      bc[0] = st[j];
      st[j] = rotl64(t, ROTC[i]);
      t = bc[0];
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i += 1) bc[i] = st[j + i];
      for (let i = 0; i < 5; i += 1) {
        st[j + i] ^= (~bc[(i + 1) % 5] & MASK64) & bc[(i + 2) % 5];
      }
    }
    st[0] ^= RC[round];
  }
}

/** Pure-TS Ethereum Keccak-256 (original Keccak padding 0x01, NOT SHA-3 0x06). */
export function keccak256(input: Uint8Array): Uint8Array {
  const rate = 136; // 1088 bits for Keccak-256
  const st = new Array<bigint>(25).fill(BigInt(0));

  const paddedLen = Math.ceil((input.length + 1) / rate) * rate;
  const padded = new Uint8Array(paddedLen);
  padded.set(input, 0);
  padded[input.length] ^= 0x01;
  padded[paddedLen - 1] ^= 0x80;

  for (let offset = 0; offset < paddedLen; offset += rate) {
    for (let i = 0; i < rate / 8; i += 1) {
      let lane = BigInt(0);
      const base = offset + i * 8;
      for (let b = 0; b < 8; b += 1) {
        lane |= BigInt(padded[base + b]) << BigInt(b * 8);
      }
      st[i] ^= lane;
    }
    keccakF1600(st);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i += 1) {
    let lane = st[i];
    for (let b = 0; b < 8; b += 1) {
      out[i * 8 + b] = Number(lane & BigInt("0xff"));
      lane >>= BigInt(8);
    }
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (clean.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error("invalid_private_key");
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * EIP-191 personal_sign (Ethereum Signed Message) using pure-JS secp256k1 + Keccak-256.
 * Works identically in Cloudflare Workers isolates and Node without nodejs_compat.
 */
export function personalSign(message: string, privateKeyHex: string): string {
  const msgBytes = TEXT_ENCODER.encode(message);
  const prefix = TEXT_ENCODER.encode(`\x19Ethereum Signed Message:\n${msgBytes.length}`);
  const combined = new Uint8Array(prefix.length + msgBytes.length);
  combined.set(prefix, 0);
  combined.set(msgBytes, prefix.length);

  const hash = keccak256(combined);
  const privKey = hexToBytes(privateKeyHex.trim());
  const recovered = secp256k1.sign(hash, privKey, { prehash: false, format: "recovered" });
  const recovery = recovered[0];
  const rAndS = recovered.slice(1, 65);
  const v = recovery + 27;
  return `0x${bytesToHex(rAndS)}${v.toString(16).padStart(2, "0")}`;
}
