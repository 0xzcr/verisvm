/**
 * Compute each model's Poseidon weight commitment and publish its public model card.
 *
 *   artifacts/models/<id>.json   (provider-private)  <- `commitment` field filled in
 *   artifacts/model-cards.json   (public)            <- cards + sha256 card hashes
 *
 * Run after `python3 ml/train.py` (npm run train does both).
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CIRCUIT, fieldToHex, modelCardHashHex, toModelCard, computeModelCommitment, type ModelFile } from '@zkinfer/core';

const root = resolve(import.meta.dirname, '..');
const modelsDir = join(root, 'artifacts', 'models');

const files = readdirSync(modelsDir).filter((f) => f.endsWith('.json')).sort();
if (files.length === 0) throw new Error('no model files found — run `python3 ml/train.py` first');

const cards = [];
for (const file of files) {
  const path = join(modelsDir, file);
  const model = JSON.parse(readFileSync(path, 'utf8')) as ModelFile;
  const { input, hidden, output } = model.arch;
  if (input !== CIRCUIT.inputs || hidden !== CIRCUIT.hidden || output !== CIRCUIT.outputs) {
    throw new Error(
      `${file}: architecture ${input}x${hidden}x${output} does not match circuit ${CIRCUIT.inputs}x${CIRCUIT.hidden}x${CIRCUIT.outputs}`,
    );
  }
  const commitment = fieldToHex(computeModelCommitment(model));
  model.commitment = commitment;
  writeFileSync(path, JSON.stringify(model, null, 1));
  const card = toModelCard(model);
  cards.push({ ...card, cardHash: modelCardHashHex(card) });
  console.log(`${model.id.padEnd(14)} commitment ${commitment}`);
}

writeFileSync(join(root, 'artifacts', 'model-cards.json'), JSON.stringify({ models: cards }, null, 2));
console.log(`wrote artifacts/model-cards.json (${cards.length} models)`);
