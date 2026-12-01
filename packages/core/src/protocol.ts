/**
 * Protocol-level types shared by the provider gateway and the web client.
 */

/**
 * How the (simulated) provider behaves. Everything except `honest` is an attack the
 * protocol must catch — the demo flips this switch live to show each defence firing.
 */
export type ProviderBehavior = 'honest' | 'substitute' | 'forge' | 'tamper' | 'replay';

export interface BehaviorInfo {
  id: ProviderBehavior;
  title: string;
  attack: string;
  caughtBy: string;
  expectedReason: RejectReasonName | null;
}

export const BEHAVIORS: Record<ProviderBehavior, BehaviorInfo> = {
  honest: {
    id: 'honest',
    title: 'Honest',
    attack: 'Runs exactly the model the customer paid for and proves it.',
    caughtBy: 'Nothing to catch: the proof verifies and the escrow pays the provider.',
    expectedReason: null,
  },
  substitute: {
    id: 'substitute',
    title: 'Model substitution',
    attack: 'Secretly serves the cheaper Model Y while billing for Model X, then proves Model Y honestly.',
    caughtBy: 'The proof is valid, but its model commitment is Model Y’s, not the one registered for Model X.',
    expectedReason: 'ModelCommitmentMismatch',
  },
  forge: {
    id: 'forge',
    title: 'Forged commitment',
    attack: 'Serves Model Y, then overwrites the proof’s public model commitment with Model X’s.',
    caughtBy: 'The Groth16 pairing check fails: public inputs are bound to the proof.',
    expectedReason: 'InvalidProof',
  },
  tamper: {
    id: 'tamper',
    title: 'Tampered output',
    attack: 'Runs Model X but reports a different label than the model produced.',
    caughtBy: 'The pairing check fails: the label is a public signal bound to the proof.',
    expectedReason: 'InvalidProof',
  },
  replay: {
    id: 'replay',
    title: 'Replayed proof',
    attack: 'Skips inference and resubmits a valid proof cached from an earlier request.',
    caughtBy: 'The proof’s input commitment doesn’t match the one the user escrowed (nonces differ).',
    expectedReason: 'InputCommitmentMismatch',
  },
};

/** Mirrors `RequestStatus` in programs/zkinfer/src/state/request.rs. */
export const REQUEST_STATUS_NAMES = ['Pending', 'Verified', 'Rejected', 'Expired'] as const;
export type RequestStatusName = (typeof REQUEST_STATUS_NAMES)[number];

/** Mirrors `RejectReason` in programs/zkinfer/src/state/request.rs. */
export const REJECT_REASON_NAMES = [
  'None',
  'ModelCommitmentMismatch',
  'InputCommitmentMismatch',
  'InvalidProof',
  'MalformedProof',
] as const;
export type RejectReasonName = (typeof REJECT_REASON_NAMES)[number];

export const REJECT_REASON_TEXT: Record<RejectReasonName, string> = {
  None: '—',
  ModelCommitmentMismatch: 'Proof was produced by a different model than the one paid for',
  InputCommitmentMismatch: 'Proof is about a different input than the one escrowed',
  InvalidProof: 'Groth16 pairing check failed (forged or tampered proof)',
  MalformedProof: 'Proof bytes or public inputs are malformed',
};

/** Body of POST /v1/inference. */
export interface InferenceRequestBody {
  /** Address of the on-chain InferenceRequest (escrow) account the user created. */
  request: string;
  /** Model id, e.g. "digits-pro". */
  model: string;
  /** 64 integer features in [0, 16]. */
  features: number[];
  /** Decimal string of the blinding nonce used in the input commitment. */
  nonce: string;
}

export type JobStage =
  | 'received'
  | 'validated'
  | 'inferring'
  | 'proving'
  | 'proved'
  | 'submitting'
  | 'verified'
  | 'rejected'
  | 'failed';

export interface JobOutput {
  logits: number[];
  label: number;
  /** Model the provider *claims* produced this output. */
  claimedModel: string;
}

export interface JobTimings {
  receivedAt: number;
  inferenceMs?: number;
  witnessMs?: number;
  provingMs?: number;
  submitMs?: number;
  totalMs?: number;
}

export interface JobView {
  id: string;
  request: string;
  model: string;
  behavior: ProviderBehavior;
  stage: JobStage;
  output?: JobOutput;
  proof?: unknown;
  publicSignals?: string[];
  prover?: string;
  txSignature?: string;
  computeUnits?: number;
  verdict?: { status: RequestStatusName; reason: RejectReasonName; slot?: number };
  error?: string;
  timings: JobTimings;
  /** Provider-internal truth, shown only on the provider console (never trusted by clients). */
  internal?: { servedModel: string; trueLabel: number; user?: string };
}

export type EventLevel = 'info' | 'success' | 'warn' | 'error';

export interface ProviderEvent {
  id: number;
  ts: number;
  type: string;
  level: EventLevel;
  message: string;
  jobId?: string;
  data?: Record<string, unknown>;
}
