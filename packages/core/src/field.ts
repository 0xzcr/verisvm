/**
 * BN254 field helpers shared by the browser, the provider services and the build scripts.
 *
 * Circuit signals live in the scalar field r. Curve point coordinates live in the base field q.
 * Solana's alt_bn128 syscalls (EIP-196/197 layout) take every value as a 32-byte big-endian word.
 */

/** BN254 scalar field modulus (the circuit's native field). */
export const BN254_R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;

/** BN254 base field modulus (coordinates of G1/G2 points). */
export const BN254_Q = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;

/** Reduce any integer (including negatives) into the scalar field. */
export function toField(value: bigint | number | string): bigint {
  const v = BigInt(value) % BN254_R;
  return v < 0n ? v + BN254_R : v;
}

/** Interpret a field element as a signed integer (values above r/2 are negative). */
export function fieldToSigned(value: bigint): bigint {
  const v = toField(value);
  return v > BN254_R / 2n ? v - BN254_R : v;
}

export function bigintToBytes32BE(value: bigint): Uint8Array {
  if (value < 0n) throw new RangeError('expected a non-negative integer');
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) throw new RangeError('integer does not fit in 32 bytes');
  return out;
}

export function bytes32BEToBigint(bytes: Uint8Array): bigint {
  if (bytes.length !== 32) throw new RangeError(`expected 32 bytes, got ${bytes.length}`);
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

/** Uniformly random field element (248 bits, always < r). Works in browsers and Node >= 19. */
export function randomFieldElement(): bigint {
  const bytes = new Uint8Array(31);
  globalThis.crypto.getRandomValues(bytes);
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) throw new Error(`invalid hex string: ${hex}`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** 0x-prefixed, 64-char hex rendering of a field element (how commitments are displayed). */
export function fieldToHex(value: bigint): string {
  return '0x' + toHex(bigintToBytes32BE(toField(value)));
}

export function hexToField(hex: string): bigint {
  return bytes32BEToBigint(fromHex(hex.padStart(hex.startsWith('0x') ? 66 : 64, '0')));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
