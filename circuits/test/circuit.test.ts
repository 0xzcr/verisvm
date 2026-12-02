/**
 * Circuit <-> TypeScript equivalence tests.
 *
 * Computes real witnesses with the compiled circuit and checks that every public output
 * equals what @zkinfer/core computes independently. Also checks the constraints reject
 * a wrong argmax hint. Run: npm run circuits:test
 */
import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  buildCircuitInput,
  forward,
  inputCommitment,
  modelCommitment,
  outputCommitment,
  randomFieldElement,
  type ModelFile,
} from '@zkinfer/core';

const root = resolve(import.meta.dirname, '..', '..');
const wasmPath = join(root, 'circuits', 'build', 'main_js', 'main.wasm');
const require = createRequire(import.meta.url);
const builder = require(join(root, 'circuits', 'build', 'main_js', 'witness_calculator.js'));

const models = ['digits-pro', 'digits-lite'].map(
  (id) => JSON.parse(readFileSync(join(root, 'artifacts', 'models', `${id}.json`), 'utf8')) as ModelFile,
);
const samples = JSON.parse(readFileSync(join(root, 'artifacts', 'samples.json'), 'utf8')).samples as {
  label: number;
  features: number[];
}[];

async function witness(input: Record<string, unknown>): Promise<bigint[]> {
  const wc = await builder(readFileSync(wasmPath));
  return wc.calculateWitness(input, true);
}

test('compiled circuit exists', () => {
  assert.ok(existsSync(wasmPath), 'run `npm run circuits` first');
});

for (const model of models) {
  test(`public outputs match @zkinfer/core for ${model.id}`, async () => {
    for (const sample of samples.slice(0, 6)) {
      const nonce = randomFieldElement();
      const { logits, label } = forward(model.weights, sample.features);
      const w = await witness(
        buildCircuitInput({ weights: model.weights, salt: model.salt, features: sample.features, nonce, label }),
      );
      // wire 0 is the constant 1; the 4 public outputs follow in declaration order.
      assert.equal(w[1], modelCommitment(model.weights, model.salt), 'model commitment');
      assert.equal(w[2], inputCommitment(sample.features, nonce), 'input commitment');
      assert.equal(w[3], outputCommitment(logits, label), 'output commitment');
      assert.equal(w[4], BigInt(label), 'predicted label');
    }
  });
}

test('premium model predicts the sample labels', () => {
  for (const s of samples) assert.equal(forward(models[0].weights, s.features).label, s.label);
});

test('a wrong argmax hint is rejected by the constraints', async () => {
  const s = samples[0];
  const { label } = forward(models[0].weights, s.features);
  const wrong = (label + 1) % 10;
  await assert.rejects(
    witness(
      buildCircuitInput({ weights: models[0].weights, salt: models[0].salt, features: s.features, nonce: 1n, label: wrong }),
    ),
  );
});
