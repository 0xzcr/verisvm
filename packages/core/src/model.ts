/**
 * Model files and public model cards.
 *
 * A provider keeps the full ModelFile (weights + salt) private. Only the ModelCard and the
 * Poseidon commitment are published; the card's sha256 is stored on-chain as `metadata_hash`
 * so the human-readable description is bound to the registered model too.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { modelCommitment } from './commitments.js';
import { fieldToHex, toHex } from './field.js';
import type { MlpWeights } from './mlp.js';

export interface ModelArch {
  type: 'mlp';
  input: number;
  hidden: number;
  output: number;
  activation: 'relu';
}

export interface ModelMetrics {
  dataset: string;
  trainSamples: number;
  testSamples: number;
  testAccuracyFloat: number;
  testAccuracyInt: number;
  parameters: number;
}

export interface ModelScales {
  input: number;
  w1: number;
  w2: number;
  hidden: number;
  logit: number;
}

/** Provider-private model file, as written by ml/train.py. */
export interface ModelFile {
  id: string;
  name: string;
  version: string;
  tier: string;
  description: string;
  arch: ModelArch;
  quantization: { scheme: string; scales: ModelScales };
  metrics: ModelMetrics;
  createdAt: string;
  salt: string;
  weights: MlpWeights;
  /** Filled in by scripts/commit-models.ts. */
  commitment?: string;
}

/** Everything a client may see about a model. */
export interface ModelCard {
  id: string;
  name: string;
  version: string;
  tier: string;
  description: string;
  arch: ModelArch;
  quantization: { scheme: string; scales: ModelScales };
  metrics: ModelMetrics;
  commitment: string;
}

export function computeModelCommitment(model: ModelFile): bigint {
  return modelCommitment(model.weights, model.salt);
}

export function toModelCard(model: ModelFile): ModelCard {
  return {
    id: model.id,
    name: model.name,
    version: model.version,
    tier: model.tier,
    description: model.description,
    arch: model.arch,
    quantization: model.quantization,
    metrics: model.metrics,
    commitment: fieldToHex(computeModelCommitment(model)),
  };
}

/** Deterministic JSON (sorted keys) so every party derives the same card hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
      .join(',') +
    '}'
  );
}

export function modelCardHash(card: ModelCard): Uint8Array {
  return sha256(new TextEncoder().encode(canonicalJson(card)));
}

export function modelCardHashHex(card: ModelCard): string {
  return toHex(modelCardHash(card));
}

/** Model ids are stored on-chain as fixed 32-byte, zero-padded UTF-8 (also a PDA seed). */
export function modelIdToBytes(id: string): Uint8Array {
  const raw = new TextEncoder().encode(id);
  if (raw.length === 0 || raw.length > 32) throw new Error('model id must be 1..32 bytes of UTF-8');
  const out = new Uint8Array(32);
  out.set(raw);
  return out;
}

export function modelIdFromBytes(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return new TextDecoder().decode(bytes.slice(0, end));
}
