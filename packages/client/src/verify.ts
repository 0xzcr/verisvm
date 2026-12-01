/**
 * Client-side verification: everything a user can check about an inference response
 * WITHOUT trusting the provider. Inputs come from three places:
 *
 *   - the user's own memory   (features + nonce they sent)
 *   - the chain               (registered commitment, verifying key, escrow record)
 *   - the provider's response (claimed output + proof) -> the thing being checked
 *
 * `groth16Verify` is injected (snarkjs.groth16.verify) so this module stays light enough
 * for the browser bundle and usable from Node.
 */
import {
  CIRCUIT,
  REJECT_REASON_TEXT,
  hexToField,
  inputCommitment,
  outputCommitment,
  fieldToHex,
  type SnarkjsProof,
  type SnarkjsVerifyingKey,
} from '@zkinfer/core';
import type { ModelView, RequestView } from './queries.js';

export type Groth16Verify = (vk: SnarkjsVerifyingKey, publicSignals: string[], proof: SnarkjsProof) => Promise<boolean>;

export type CheckId = 'proof' | 'model' | 'input' | 'output' | 'chain';

export interface VerificationCheck {
  id: CheckId;
  label: string;
  ok: boolean | null; // null = not applicable / still pending
  detail: string;
}

export interface VerificationReport {
  ok: boolean;
  checks: VerificationCheck[];
  proofValid: boolean;
  /** Which registered model the proof's commitment actually belongs to (catches substitution). */
  provenModel: ModelView | null;
}

export interface VerificationInput {
  proof: SnarkjsProof;
  publicSignals: string[];
  features: number[];
  nonce: string;
  output: { logits: number[]; label: number };
  paidModel: ModelView;
  registry: ModelView[];
  verifyingKey: SnarkjsVerifyingKey;
  request?: RequestView | null;
  groth16Verify: Groth16Verify;
}

const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

export async function verifyInference(v: VerificationInput): Promise<VerificationReport> {
  const S = CIRCUIT.signals;
  const sig = (i: number) => fieldToHex(BigInt(v.publicSignals[i] ?? '0'));
  const checks: VerificationCheck[] = [];

  // 1. The proof itself, under the verifying key read from the chain.
  let proofValid = false;
  try {
    proofValid = v.publicSignals.length === CIRCUIT.numPublicSignals && (await v.groth16Verify(v.verifyingKey, v.publicSignals, v.proof));
  } catch {
    proofValid = false;
  }
  checks.push({
    id: 'proof',
    label: 'Zero-knowledge proof is valid',
    ok: proofValid,
    detail: proofValid
      ? 'Groth16 pairing check passed under the on-chain verifying key'
      : 'Pairing check FAILED: the public signals were not produced by this proof',
  });

  // 2. Model identity: which registered commitment does the proof attest to?
  const provenCommitment = sig(S.modelCommitment);
  const provenModel = v.registry.find((m) => m.commitment === provenCommitment) ?? null;
  const modelOk = provenCommitment === v.paidModel.commitment;
  checks.push({
    id: 'model',
    label: `Output came from ${v.paidModel.name} (the model you paid for)`,
    ok: modelOk,
    detail: modelOk
      ? `Proof commits to ${short(provenCommitment)}, matching the on-chain registry`
      : provenModel
        ? `Proof commits to ${provenModel.name} v${provenModel.version} (${short(provenCommitment)}), not ${v.paidModel.name}`
        : `Proof commits to an unregistered model ${short(provenCommitment)}`,
  });

  // 3. Input binding: the proof is about MY input (nonce makes replays useless).
  const myInput = fieldToHex(inputCommitment(v.features, v.nonce));
  const inputOk = sig(S.inputCommitment) === myInput && (!v.request || v.request.inputCommitment === myInput);
  checks.push({
    id: 'input',
    label: 'Proof is about your exact input',
    ok: inputOk,
    detail: inputOk
      ? `Poseidon(your input ‖ nonce) = ${short(myInput)}`
      : `Proof is about input ${short(sig(S.inputCommitment))}, yours is ${short(myInput)}`,
  });

  // 4. Output binding: what the provider TOLD me equals what the proof says.
  const claimed = fieldToHex(outputCommitment(v.output.logits, v.output.label));
  const provenLabel = hexToField(sig(S.predictedLabel));
  const commitmentOk = sig(S.outputCommitment) === claimed;
  const labelOk = provenLabel === BigInt(v.output.label);
  checks.push({
    id: 'output',
    label: 'Returned answer matches the proven output',
    ok: commitmentOk && labelOk,
    detail:
      commitmentOk && labelOk
        ? `Label ${v.output.label} and all ${v.output.logits.length} logits match the output commitment`
        : !labelOk
          ? `Provider returned label ${v.output.label}; the proof says ${provenLabel}`
          : `The returned answer does not hash to the proof's output commitment (the model computed something else)`,
  });

  // 5. Settlement: what the on-chain verifier decided (independent of this browser).
  if (v.request) {
    const st = v.request.status;
    checks.push({
      id: 'chain',
      label: 'Solana verifier agrees',
      ok: st === 'Pending' ? null : st === 'Verified',
      detail:
        st === 'Verified'
          ? `Verified at slot ${v.request.resolvedSlot}; escrow released to the provider`
          : st === 'Rejected'
            ? `Rejected: ${REJECT_REASON_TEXT[v.request.rejectReason]}; escrow refunded + bond slashed`
            : st === 'Expired'
              ? 'No proof arrived in time; escrow refunded'
              : 'Waiting for the provider to submit the proof on-chain…',
    });
  }

  const ok = checks.every((c) => c.ok !== false) && checks.filter((c) => c.id !== 'chain').every((c) => c.ok === true);
  return { ok, checks, proofValid, provenModel };
}
