/**
 * Poseidon commitments — the TypeScript mirror of `PoseidonChain` in
 * circuits/src/zkinfer_mlp.circom. Any change here must be made in the circuit too
 * (circuits/test/circuit.test.ts checks they agree on real witnesses).
 *
 *   state_0     = TAG
 *   state_{k+1} = Poseidon16(state_k, chunk_k[0..15])   (last chunk zero-padded)
 *   commitment  = state_last
 */
import { poseidon16 } from 'poseidon-lite';
import { toField } from './field.js';
import type { MlpWeights } from './mlp.js';

export const TAG_MODEL = 1n;
export const TAG_INPUT = 2n;
export const TAG_OUTPUT = 3n;
export const POSEIDON_RATE = 15;

export function poseidonChain(tag: bigint, elements: readonly (bigint | number | string)[]): bigint {
  if (elements.length === 0) throw new Error('poseidonChain needs at least one element');
  const chunks = Math.ceil(elements.length / POSEIDON_RATE);
  let state = tag;
  for (let c = 0; c < chunks; c++) {
    const inputs: bigint[] = [state];
    for (let j = 0; j < POSEIDON_RATE; j++) {
      const idx = c * POSEIDON_RATE + j;
      inputs.push(idx < elements.length ? toField(elements[idx]) : 0n);
    }
    state = poseidon16(inputs);
  }
  return state;
}

export const INT8_MIN = -127;
export const INT8_MAX = 128; // the circuit's 8-bit check on (w + 127) admits [-127, 128]
const BYTES_PER_ELEMENT = 31;

/**
 * Mirror of `PackInt8` in the circuit: each weight w becomes the byte (w + 127), and bytes are
 * packed little-endian, 31 per field element (248 bits < r, so packing never wraps).
 */
export function packWeights(weights: readonly number[]): bigint[] {
  const out: bigint[] = [];
  for (let p = 0; p * BYTES_PER_ELEMENT < weights.length; p++) {
    let acc = 0n;
    let base = 1n;
    for (let k = 0; k < BYTES_PER_ELEMENT; k++) {
      const idx = p * BYTES_PER_ELEMENT + k;
      if (idx >= weights.length) break;
      const w = weights[idx];
      if (!Number.isInteger(w) || w < INT8_MIN || w > INT8_MAX) throw new RangeError(`weight ${w} is not int8`);
      acc += BigInt(w + 127) * base;
      base <<= 8n;
    }
    out.push(acc);
  }
  return out;
}

/**
 * Canonical commitment preimage of a model:
 *   pack8(w1 row-major || w2 row-major) || b1 || b2 || salt
 */
export function flattenModel(weights: MlpWeights, salt: bigint | string): bigint[] {
  const int8: number[] = [];
  for (const row of weights.w1) int8.push(...row);
  for (const row of weights.w2) int8.push(...row);
  return [
    ...packWeights(int8),
    ...weights.b1.map((v) => toField(v)),
    ...weights.b2.map((v) => toField(v)),
    toField(salt),
  ];
}

/** Binding + hiding commitment to the model weights (what gets registered on-chain). */
export function modelCommitment(weights: MlpWeights, salt: bigint | string): bigint {
  return poseidonChain(TAG_MODEL, flattenModel(weights, salt));
}

/** Commitment to the user's input, blinded by a fresh nonce so the chain learns nothing about it. */
export function inputCommitment(features: readonly number[], nonce: bigint | string): bigint {
  return poseidonChain(TAG_INPUT, [...features.map((v) => toField(v)), toField(nonce)]);
}

/** Commitment to the model output (all logits + the predicted label). */
export function outputCommitment(logits: readonly (number | bigint)[], label: number): bigint {
  return poseidonChain(TAG_OUTPUT, [...logits.map((v) => toField(v)), toField(label)]);
}
