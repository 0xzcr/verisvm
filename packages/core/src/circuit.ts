/**
 * Circuit interface: dimensions, public-signal layout and witness construction.
 * Must stay in sync with circuits/src/main.circom.
 */
import { toField } from './field.js';
import type { MlpWeights } from './mlp.js';

export const CIRCUIT = {
  name: 'zkinfer-mlp-64x32x10',
  inputs: 64,
  hidden: 32,
  outputs: 10,
  /** Indices into snarkjs `publicSignals`. */
  signals: {
    modelCommitment: 0,
    inputCommitment: 1,
    outputCommitment: 2,
    predictedLabel: 3,
  },
  numPublicSignals: 4,
} as const;

/** Input features are UCI optdigits 4x4 block counts. */
export const FEATURE_MIN = 0;
export const FEATURE_MAX = 16;

export function validateFeatures(features: readonly number[]): void {
  if (features.length !== CIRCUIT.inputs) throw new Error(`expected ${CIRCUIT.inputs} features, got ${features.length}`);
  for (const f of features) {
    if (!Number.isInteger(f) || f < FEATURE_MIN || f > FEATURE_MAX) {
      throw new Error(`features must be integers in [${FEATURE_MIN}, ${FEATURE_MAX}]`);
    }
  }
}

export type CircuitInput = Record<string, string | string[] | string[][]>;

const fs = (v: number | bigint | string) => toField(v).toString();

/** Build the snarkjs witness input. Negative weights are mapped into the field explicitly. */
export function buildCircuitInput(args: {
  weights: MlpWeights;
  salt: bigint | string;
  features: readonly number[];
  nonce: bigint | string;
  label: number;
}): CircuitInput {
  const { weights, salt, features, nonce, label } = args;
  return {
    x: features.map(fs),
    inputNonce: fs(nonce),
    w1: weights.w1.map((row) => row.map(fs)),
    b1: weights.b1.map(fs),
    w2: weights.w2.map((row) => row.map(fs)),
    b2: weights.b2.map(fs),
    modelSalt: fs(salt),
    label: fs(label),
  };
}
