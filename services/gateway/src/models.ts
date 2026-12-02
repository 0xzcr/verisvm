import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CIRCUIT,
  bigintToBytes32BE,
  computeModelCommitment,
  fieldToHex,
  modelCardHash,
  modelIdToBytes,
  toHex,
  toModelCard,
  type ModelCard,
  type ModelFile,
} from '@zkinfer/core';
import type { Config } from './config.js';

/** A model the provider can serve: private weights + everything needed to register it. */
export interface LoadedModel {
  id: string;
  file: ModelFile;
  card: ModelCard;
  cardHash: Uint8Array;
  commitment: bigint;
  commitmentHex: string;
  commitmentBytes: Uint8Array;
  modelIdBytes: Uint8Array;
  priceLamports: bigint;
}

export function loadModels(config: Config): Map<string, LoadedModel> {
  const models = new Map<string, LoadedModel>();
  for (const f of readdirSync(config.modelsDir).filter((n) => n.endsWith('.json')).sort()) {
    const file = JSON.parse(readFileSync(join(config.modelsDir, f), 'utf8')) as ModelFile;
    const { input, hidden, output } = file.arch;
    if (input !== CIRCUIT.inputs || hidden !== CIRCUIT.hidden || output !== CIRCUIT.outputs) {
      throw new Error(`${f}: architecture does not match the deployed circuit`);
    }
    const commitment = computeModelCommitment(file);
    if (file.commitment && file.commitment !== fieldToHex(commitment)) {
      throw new Error(`${f}: stored commitment is stale; run \`npm run commit-models\``);
    }
    const card = toModelCard(file);
    models.set(file.id, {
      id: file.id,
      file,
      card,
      cardHash: modelCardHash(card),
      commitment,
      commitmentHex: fieldToHex(commitment),
      commitmentBytes: bigintToBytes32BE(commitment),
      modelIdBytes: modelIdToBytes(file.id),
      priceLamports: config.prices[file.id] ?? config.defaultPriceLamports,
    });
  }
  if (models.size === 0) throw new Error(`no models in ${config.modelsDir}; run \`npm run train\``);
  return models;
}

/** Public catalog entry (no weights, no salt). */
export function publicModel(m: LoadedModel) {
  return { ...m.card, cardHash: toHex(m.cardHash), priceLamports: m.priceLamports };
}
