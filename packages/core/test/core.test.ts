import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  BN254_R,
  bigintToBytes32BE,
  bytes32BEToBigint,
  canonicalJson,
  decodeVerifyingKey,
  encodeVerifyingKey,
  featuresFromIntensity,
  fieldToHex,
  fieldToSigned,
  forward,
  fromHex,
  hexToField,
  inputCommitment,
  modelCardHashHex,
  modelCommitment,
  modelIdFromBytes,
  modelIdToBytes,
  outputCommitment,
  packWeights,
  poseidonChain,
  softmax,
  toField,
  toHex,
  toModelCard,
  verifyingKeyHash,
  type ModelFile,
  type SnarkjsVerifyingKey,
} from '../src/index.js';

const root = resolve(import.meta.dirname, '..', '..', '..');
const model = JSON.parse(readFileSync(join(root, 'artifacts', 'models', 'digits-pro.json'), 'utf8')) as ModelFile;
const samples = JSON.parse(readFileSync(join(root, 'artifacts', 'samples.json'), 'utf8')).samples as {
  label: number;
  features: number[];
}[];

test('field: negatives map into Fr and back', () => {
  assert.equal(toField(-1), BN254_R - 1n);
  assert.equal(fieldToSigned(toField(-12345)), -12345n);
  assert.equal(fieldToSigned(toField(987)), 987n);
  const x = 0x1234567890abcdefn;
  assert.equal(bytes32BEToBigint(bigintToBytes32BE(x)), x);
  assert.equal(hexToField(fieldToHex(x)), x);
  assert.deepEqual(fromHex(toHex(new Uint8Array([0, 1, 254, 255]))), new Uint8Array([0, 1, 254, 255]));
});

test('poseidonChain: deterministic and domain-separated', () => {
  const xs = [1n, 2n, 3n];
  assert.equal(poseidonChain(2n, xs), poseidonChain(2n, xs));
  assert.notEqual(poseidonChain(2n, xs), poseidonChain(3n, xs));
  // a different length is a different commitment (no padding collision at the chunk boundary)
  assert.notEqual(poseidonChain(1n, new Array(15).fill(0n)), poseidonChain(1n, new Array(16).fill(0n)));
});

test('packWeights: injective little-endian byte packing, 31 per element', () => {
  const w = Array.from({ length: 40 }, (_, i) => (i % 2 ? -127 + (i % 7) : 128 - (i % 7)));
  const packed = packWeights(w);
  assert.equal(packed.length, 2);
  const bytes: number[] = [];
  for (const p of packed) {
    let v = p;
    for (let k = 0; k < 31 && bytes.length < w.length; k++) {
      bytes.push(Number(v & 0xffn));
      v >>= 8n;
    }
  }
  assert.deepEqual(bytes.map((b) => b - 127), w);
  assert.throws(() => packWeights([129]));
  assert.throws(() => packWeights([-128]));
});

test('model commitment: matches the stored commitment, sensitive to every weight and the salt', () => {
  const c = modelCommitment(model.weights, model.salt);
  assert.equal(fieldToHex(c), model.commitment);
  const tweaked = structuredClone(model.weights);
  tweaked.w2[9][31] += tweaked.w2[9][31] < 100 ? 1 : -1;
  assert.notEqual(modelCommitment(tweaked, model.salt), c);
  assert.notEqual(modelCommitment(model.weights, BigInt(model.salt) + 1n), c);
});

test('input/output commitments: nonce blinds the input, label binds the output', () => {
  const f = samples[0].features;
  assert.notEqual(inputCommitment(f, 1n), inputCommitment(f, 2n));
  const { logits, label } = forward(model.weights, f);
  assert.notEqual(outputCommitment(logits, label), outputCommitment(logits, (label + 1) % 10));
});

test('forward: the premium model classifies the published samples', () => {
  for (const s of samples) assert.equal(forward(model.weights, s.features).label, s.label);
  const probs = softmax(forward(model.weights, samples[0].features).logits, model.quantization.scales.logit);
  assert.ok(Math.abs(probs.reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test('verifying key: Solana encoding round-trips and hashes to circuit.json', { skip: !existsSync(join(root, 'artifacts', 'circuit', 'verification_key.json')) }, () => {
  const vk = JSON.parse(readFileSync(join(root, 'artifacts', 'circuit', 'verification_key.json'), 'utf8')) as SnarkjsVerifyingKey;
  const enc = encodeVerifyingKey(vk);
  const back = decodeVerifyingKey(enc);
  assert.deepEqual(back.vk_alpha_1.slice(0, 2), vk.vk_alpha_1.slice(0, 2));
  assert.deepEqual(back.vk_beta_2.slice(0, 2), vk.vk_beta_2.slice(0, 2));
  assert.deepEqual(back.IC.map((p) => p.slice(0, 2)), vk.IC.map((p) => p.slice(0, 2)));
  const info = JSON.parse(readFileSync(join(root, 'artifacts', 'circuit', 'circuit.json'), 'utf8'));
  assert.equal(toHex(verifyingKeyHash(enc)), info.vkHash);
});

test('preprocess: a drawn vertical bar becomes a centred, bounded 8x8 digit', () => {
  const W = 200;
  const img = new Uint8Array(W * W);
  for (let y = 30; y < 170; y++) for (let x = 92; x < 108; x++) img[y * W + x] = 255;
  const res = featuresFromIntensity(img, W, W);
  assert.ok(res);
  assert.equal(res.features.length, 64);
  assert.ok(res.features.every((v) => v >= 0 && v <= 16));
  const cols = Array.from({ length: 8 }, (_, c) => res.features.filter((_, k) => k % 8 === c).reduce((a, b) => a + b, 0));
  assert.ok(cols[3] + cols[4] > 0.8 * cols.reduce((a, b) => a + b, 0), 'ink is centred');
  assert.equal(featuresFromIntensity(new Uint8Array(W * W), W, W), null);
});

test('model card: canonical JSON and model ids', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  const card = toModelCard(model);
  assert.equal(modelCardHashHex(card), modelCardHashHex(JSON.parse(JSON.stringify(card))));
  assert.equal(modelIdFromBytes(modelIdToBytes('digits-pro')), 'digits-pro');
  assert.throws(() => modelIdToBytes('x'.repeat(33)));
});
