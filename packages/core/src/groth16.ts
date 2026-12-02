/**
 * Groth16 (snarkjs, BN254) <-> Solana alt_bn128 encodings.
 *
 * Solana's alt_bn128 syscalls follow Ethereum's EIP-196/197 big-endian layout:
 *   G1 = x || y                       (2 x 32 bytes)
 *   G2 = x.c1 || x.c0 || y.c1 || y.c0 (4 x 32 bytes, imaginary part first)
 *   Fr = 32-byte big-endian scalar
 *
 * snarkjs stores G2 coordinates as [c0, c1], so the halves are swapped when encoding.
 * The on-chain verifier (programs/zkinfer/src/groth16.rs) negates proof.A itself,
 * so proofs are submitted exactly as snarkjs produced them.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { BN254_Q, BN254_R, bigintToBytes32BE, bytes32BEToBigint } from './field.js';

export interface SnarkjsProof {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
  protocol?: string;
  curve?: string;
}

export interface SnarkjsVerifyingKey {
  protocol: 'groth16';
  curve: 'bn128';
  nPublic: number;
  vk_alpha_1: string[];
  vk_beta_2: string[][];
  vk_gamma_2: string[][];
  vk_delta_2: string[][];
  IC: string[][];
  [extra: string]: unknown;
}

export interface EncodedProof {
  a: Uint8Array; // 64
  b: Uint8Array; // 128
  c: Uint8Array; // 64
}

export interface EncodedVerifyingKey {
  alpha: Uint8Array; // G1, 64
  beta: Uint8Array; // G2, 128
  gamma: Uint8Array; // G2, 128
  delta: Uint8Array; // G2, 128
  ic: Uint8Array[]; // G1 x (nPublic + 1)
}

function fq(v: string): Uint8Array {
  const n = BigInt(v);
  if (n < 0n || n >= BN254_Q) throw new RangeError('coordinate is not a canonical base-field element');
  return bigintToBytes32BE(n);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function g1ToBytes(p: readonly string[]): Uint8Array {
  return concat([fq(p[0]), fq(p[1])]);
}

export function g2ToBytes(p: readonly (readonly string[])[]): Uint8Array {
  return concat([fq(p[0][1]), fq(p[0][0]), fq(p[1][1]), fq(p[1][0])]);
}

export function g1FromBytes(b: Uint8Array): string[] {
  return [bytes32BEToBigint(b.slice(0, 32)).toString(), bytes32BEToBigint(b.slice(32, 64)).toString(), '1'];
}

export function g2FromBytes(b: Uint8Array): string[][] {
  const w = (i: number) => bytes32BEToBigint(b.slice(32 * i, 32 * i + 32)).toString();
  return [
    [w(1), w(0)],
    [w(3), w(2)],
    ['1', '0'],
  ];
}

export function encodeProof(proof: SnarkjsProof): EncodedProof {
  return { a: g1ToBytes(proof.pi_a), b: g2ToBytes(proof.pi_b), c: g1ToBytes(proof.pi_c) };
}

/** Public signals as 32-byte big-endian scalars (each must be < r, as the verifier requires). */
export function encodePublicSignals(signals: readonly string[]): Uint8Array[] {
  return signals.map((s) => {
    const v = BigInt(s);
    if (v < 0n || v >= BN254_R) throw new RangeError('public signal is not a canonical scalar');
    return bigintToBytes32BE(v);
  });
}

export function encodeVerifyingKey(vk: SnarkjsVerifyingKey): EncodedVerifyingKey {
  if (vk.protocol !== 'groth16' || vk.curve !== 'bn128') throw new Error('only Groth16 over BN254 is supported');
  if (vk.IC.length !== vk.nPublic + 1) throw new Error('IC length must be nPublic + 1');
  return {
    alpha: g1ToBytes(vk.vk_alpha_1),
    beta: g2ToBytes(vk.vk_beta_2),
    gamma: g2ToBytes(vk.vk_gamma_2),
    delta: g2ToBytes(vk.vk_delta_2),
    ic: vk.IC.map((p) => g1ToBytes(p)),
  };
}

/** Rebuild a snarkjs verifying key from on-chain bytes (lets clients verify without trusting the provider). */
export function decodeVerifyingKey(enc: EncodedVerifyingKey): SnarkjsVerifyingKey {
  return {
    protocol: 'groth16',
    curve: 'bn128',
    nPublic: enc.ic.length - 1,
    vk_alpha_1: g1FromBytes(enc.alpha),
    vk_beta_2: g2FromBytes(enc.beta),
    vk_gamma_2: g2FromBytes(enc.gamma),
    vk_delta_2: g2FromBytes(enc.delta),
    IC: enc.ic.map((p) => g1FromBytes(p)),
  };
}

/**
 * Content address of a verifying key: sha256(alpha || beta || gamma || delta || ic_0 || ... || ic_n).
 * The program recomputes this on registration and uses it as the circuit PDA seed.
 */
export function verifyingKeyHash(enc: EncodedVerifyingKey): Uint8Array {
  return sha256(concat([enc.alpha, enc.beta, enc.gamma, enc.delta, ...enc.ic]));
}
