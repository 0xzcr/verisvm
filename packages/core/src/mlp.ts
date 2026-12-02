/**
 * Bit-exact integer reference of the circuit's forward pass (see ml/train.py `int_forward`).
 *
 *   a1     = w1 . x + b1
 *   h      = max(a1, 0)
 *   logits = w2 . h + b2
 *   label  = first argmax(logits)
 *
 * All values stay far below 2^53 for int8 weights and inputs in [0, 16], so plain numbers are exact;
 * every intermediate is still checked with Number.isSafeInteger to fail loudly rather than silently.
 */

export interface MlpWeights {
  w1: number[][]; // [hidden][input]
  b1: number[]; // [hidden]
  w2: number[][]; // [output][hidden]
  b2: number[]; // [output]
}

export interface InferenceResult {
  hidden: number[];
  logits: number[];
  label: number;
}

function assertSafe(v: number, what: string): number {
  if (!Number.isSafeInteger(v)) throw new RangeError(`${what} overflowed the safe integer range`);
  return v;
}

export function forward(weights: MlpWeights, x: readonly number[]): InferenceResult {
  const inputs = weights.w1[0]?.length ?? 0;
  if (x.length !== inputs) throw new Error(`expected ${inputs} input features, got ${x.length}`);
  for (const v of x) if (!Number.isInteger(v)) throw new Error('input features must be integers');

  const hidden = weights.w1.map((row, i) => {
    let acc = weights.b1[i];
    for (let j = 0; j < row.length; j++) acc += row[j] * x[j];
    return Math.max(assertSafe(acc, 'hidden pre-activation'), 0);
  });

  const logits = weights.w2.map((row, o) => {
    let acc = weights.b2[o];
    for (let i = 0; i < row.length; i++) acc += row[i] * hidden[i];
    return assertSafe(acc, 'logit');
  });

  let label = 0;
  for (let o = 1; o < logits.length; o++) if (logits[o] > logits[label]) label = o;
  return { hidden, logits, label };
}

/** Dequantized softmax for display (probabilities are NOT part of the proven statement). */
export function softmax(logits: readonly number[], logitScale: number): number[] {
  const z = logits.map((l) => l * logitScale);
  const m = Math.max(...z);
  const e = z.map((v) => Math.exp(v - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}
