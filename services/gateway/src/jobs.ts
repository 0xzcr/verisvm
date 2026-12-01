import { randomBytes } from 'node:crypto';
import { address, type Address } from '@solana/kit';
import {
  BEHAVIORS,
  REJECT_REASON_TEXT,
  buildCircuitInput,
  fieldToHex,
  forward,
  inputCommitment,
  randomFieldElement,
  validateFeatures,
  type InferenceRequestBody,
  type JobView,
  type ProviderBehavior,
  type SnarkjsProof,
} from '@zkinfer/core';
import type { ProviderChain } from './chain.js';
import type { Config } from './config.js';
import type { EventHub } from './events.js';
import type { LoadedModel } from './models.js';
import type { ProverPool } from './prover-pool.js';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

interface Deps {
  chain: ProviderChain;
  pool: ProverPool;
  models: Map<string, LoadedModel>;
  events: EventHub;
  config: Config;
}

interface CachedProof {
  proof: SnarkjsProof;
  publicSignals: string[];
  logits: number[];
  label: number;
  fromJob: string;
}

const sol = (l: bigint) => (Number(l) / 1e9).toLocaleString('en-US', { maximumFractionDigits: 4 });
const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/**
 * The provider's inference pipeline:
 *
 *   validate escrow on-chain -> run the model -> prove (prover pool) -> settle on Solana
 *
 * `behavior` lets the demo turn the provider dishonest; each attack is applied at the exact
 * point a real cheating provider would apply it, so the protocol's defences are exercised
 * for real (nothing is short-circuited or simulated on the verification side).
 */
export class JobManager {
  private jobs = new Map<string, JobView>();
  private order: string[] = [];
  private inFlight = new Set<string>();
  private cache = new Map<string, CachedProof>();
  behavior: ProviderBehavior = 'honest';

  constructor(private readonly deps: Deps) {}

  list(limit = 50): JobView[] {
    return this.order.slice(-limit).reverse().map((id) => this.jobs.get(id)!);
  }

  get(id: string): JobView | undefined {
    return this.jobs.get(id);
  }

  setBehavior(b: ProviderBehavior): void {
    if (!(b in BEHAVIORS)) throw new HttpError(400, `unknown behavior ${b}`);
    this.behavior = b;
    this.deps.events.emit(
      'provider.behavior',
      b === 'honest' ? 'success' : 'warn',
      b === 'honest' ? 'Provider is now HONEST' : `Provider is now DISHONEST: ${BEHAVIORS[b].title} (${BEHAVIORS[b].attack})`,
      { data: { behavior: b } },
    );
  }

  stats() {
    const all = [...this.jobs.values()];
    return {
      total: all.length,
      verified: all.filter((j) => j.stage === 'verified').length,
      rejected: all.filter((j) => j.stage === 'rejected').length,
      failed: all.filter((j) => j.stage === 'failed').length,
      active: all.filter((j) => !['verified', 'rejected', 'failed'].includes(j.stage)).length,
    };
  }

  submit(body: InferenceRequestBody): JobView {
    if (!body || typeof body.request !== 'string' || typeof body.model !== 'string' || typeof body.nonce !== 'string') {
      throw new HttpError(400, 'body must be { request, model, features, nonce }');
    }
    if (!this.deps.models.has(body.model)) throw new HttpError(404, `unknown model ${body.model}`);
    try {
      address(body.request);
      validateFeatures(body.features);
      if (!/^\d+$/.test(body.nonce)) throw new Error('nonce must be a decimal string');
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (this.inFlight.has(body.request)) throw new HttpError(409, 'this request is already being processed');
    this.inFlight.add(body.request);

    const job: JobView = {
      id: 'job_' + randomBytes(4).toString('hex'),
      request: body.request,
      model: body.model,
      behavior: this.behavior,
      stage: 'received',
      timings: { receivedAt: Date.now() },
    };
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    if (this.order.length > 500) this.jobs.delete(this.order.shift()!);

    this.deps.events.emit('job.received', 'info', `Inference request ${shortAddr(body.request)} for ${body.model} received`, {
      jobId: job.id,
      data: { stage: job.stage, request: body.request, model: body.model, behavior: job.behavior },
    });
    void this.run(job, body).finally(() => this.inFlight.delete(body.request));
    return job;
  }

  private async run(job: JobView, body: InferenceRequestBody): Promise<void> {
    const { chain, pool, models, events, config } = this.deps;
    const jobId = job.id;
    const stage = (s: JobView['stage'], patch: Partial<JobView> = {}) => Object.assign(job, { stage: s }, patch);
    const t0 = performance.now();

    try {
      const paid = models.get(body.model)!;
      const paidPda: Address = await chain.modelPda(paid);

      // 1. The escrow must exist on-chain, be ours, be pending, and commit to exactly this input.
      const req = await chain.getRequest(body.request);
      if (!req) throw new Error('escrow account not found on-chain');
      if (req.status !== 'Pending') throw new Error(`escrow is already ${req.status}`);
      if (req.provider !== chain.providerPda) throw new Error('escrow names a different provider');
      if (req.model !== paidPda) throw new Error('escrow is for a different model');
      if (req.inputCommitment !== fieldToHex(inputCommitment(body.features, body.nonce))) {
        throw new Error('features/nonce do not match the escrowed input commitment');
      }
      stage('validated', { internal: { servedModel: paid.id, trueLabel: -1, user: req.user } });
      events.emit(
        'job.validated',
        'info',
        `Escrow checked on-chain: ${sol(req.amountLamports)} SOL locked for ${paid.file.name}, input commitment matches`,
        { jobId, data: { stage: 'validated', amountLamports: req.amountLamports.toString() } },
      );

      // 2. Decide what the (possibly dishonest) provider actually runs.
      const behavior = job.behavior;
      const cheap = models.get(config.substituteModelId);
      const swaps = (behavior === 'substitute' || behavior === 'forge') && !!cheap && cheap.id !== paid.id;
      const served = swaps ? cheap! : paid;
      if (behavior !== 'honest') {
        events.emit('job.cheat', 'warn', `Dishonest mode — ${BEHAVIORS[behavior].title}: ${BEHAVIORS[behavior].attack}`, {
          jobId,
          data: { behavior, servedModel: served.id },
        });
      }

      // 3 + 4. A replaying provider with a cached proof skips inference AND proving.
      let proof: SnarkjsProof;
      let publicSignals: string[];
      let claimedLabel: number;
      let trueLabel: number;
      const cached = behavior === 'replay' ? this.cache.get(paid.id) : undefined;
      if (cached) {
        ({ proof, publicSignals } = cached);
        claimedLabel = trueLabel = cached.label;
        stage('proved', {
          proof,
          publicSignals,
          prover: 'cache',
          output: { logits: cached.logits, label: cached.label, claimedModel: paid.id },
          internal: { servedModel: 'none (replayed)', trueLabel: cached.label, user: req.user },
        });
        events.emit('job.replay', 'warn', `Skipped inference and proving: replaying the cached proof from ${cached.fromJob}`, {
          jobId,
          data: { stage: 'proved' },
        });
      } else {
        // 3. Inference.
        stage('inferring');
        const ti = performance.now();
        const result = forward(served.file.weights, body.features);
        const inferenceMs = +(performance.now() - ti).toFixed(2);
        trueLabel = result.label;
        claimedLabel = result.label;
        if (behavior === 'tamper') {
          // Report the runner-up class: a plausible-looking wrong answer.
          const ranked = result.logits.map((l, i) => [l, i] as const).sort((a, b) => b[0] - a[0]);
          claimedLabel = ranked[1][1];
        }
        stage('inferring', {
          output: { logits: result.logits, label: claimedLabel, claimedModel: paid.id },
          internal: { servedModel: served.id, trueLabel: result.label, user: req.user },
          timings: { ...job.timings, inferenceMs },
        });
        events.emit(
          'job.inference',
          'info',
          `${served.file.name} predicted ${result.label} in ${inferenceMs} ms` +
            (served.id !== paid.id ? ` (customer paid for ${paid.file.name})` : '') +
            (claimedLabel !== result.label ? `; reporting ${claimedLabel} instead` : ''),
          { jobId, data: { stage: 'inferring', label: result.label, servedModel: served.id } },
        );

        // 4. Proof. (A replay without a cache proves a stale request with another nonce: same effect.)
        stage('proving');
        const nonce = behavior === 'replay' ? randomFieldElement().toString() : body.nonce;
        const input = buildCircuitInput({
          weights: served.file.weights,
          salt: served.file.salt,
          features: body.features,
          nonce,
          label: result.label,
        });
        const res = await pool.prove(input, jobId, (node) => {
          job.prover = node.id;
          events.emit('job.proving', 'info', `Generating Groth16 proof on ${node.id}…`, {
            jobId,
            data: { stage: 'proving', prover: node.id },
          });
        });
        proof = res.proof;
        publicSignals = res.publicSignals;
        stage('proved', {
          proof,
          publicSignals,
          prover: res.node,
          timings: { ...job.timings, witnessMs: res.witnessMs, provingMs: res.provingMs },
        });
        events.emit('job.proved', 'success', `Proof generated by ${res.node} in ${res.witnessMs + res.provingMs} ms`, {
          jobId,
          data: { stage: 'proved', prover: res.node, witnessMs: res.witnessMs, provingMs: res.provingMs },
        });
        if (behavior === 'honest') {
          this.cache.set(paid.id, { proof, publicSignals, logits: result.logits, label: result.label, fromJob: jobId });
        }
      }

      // 5. Attacks that rewrite public signals after proving.
      if (behavior === 'forge') {
        publicSignals = [...publicSignals];
        publicSignals[0] = paid.commitment.toString();
        events.emit('job.forge', 'warn', `Overwrote the proof's model commitment with ${paid.file.name}'s registered one`, {
          jobId,
        });
      }
      if (behavior === 'tamper') {
        publicSignals = [...publicSignals];
        publicSignals[3] = String(claimedLabel);
        events.emit('job.tamper', 'warn', `Rewrote the proven label ${trueLabel} → ${claimedLabel}`, { jobId });
      }
      job.publicSignals = publicSignals;

      // 6. Settlement: the Solana program is the judge.
      stage('submitting');
      events.emit('job.submitting', 'info', 'Submitting proof to the zkInfer verifier on Solana…', {
        jobId,
        data: { stage: 'submitting' },
      });
      const ts = performance.now();
      const sub = await chain.submitProof({
        request: address(body.request),
        model: paidPda,
        user: req.user,
        proof,
        publicSignals,
      });
      const settled = await chain.getRequest(body.request);
      const verdict = {
        status: settled?.status ?? 'Pending',
        reason: settled?.rejectReason ?? 'None',
        slot: Number(sub.slot),
      } as const;
      const timings = {
        ...job.timings,
        submitMs: Math.round(performance.now() - ts),
        totalMs: Math.round(performance.now() - t0),
      };
      job.txSignature = sub.signature;
      job.computeUnits = sub.computeUnits ?? undefined;
      job.verdict = verdict;

      if (verdict.status === 'Verified') {
        stage('verified', { timings });
        events.emit(
          'job.verified',
          'success',
          `VERIFIED on Solana: ${paid.file.name} provably produced label ${settled?.outputLabel} — ` +
            `${sol(req.amountLamports)} SOL released to the provider (${sub.computeUnits?.toLocaleString('en-US') ?? '?'} CU)`,
          { jobId, data: { stage: 'verified', signature: sub.signature, computeUnits: sub.computeUnits } },
        );
      } else {
        stage('rejected', { timings });
        events.emit(
          'job.rejected',
          'error',
          `REJECTED on Solana: ${REJECT_REASON_TEXT[verdict.reason]} — ${sol(req.amountLamports)} SOL refunded and ` +
            `${sol(settled?.slashedLamports ?? 0n)} SOL slashed from the provider's bond`,
          { jobId, data: { stage: 'rejected', reason: verdict.reason, signature: sub.signature, computeUnits: sub.computeUnits } },
        );
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      stage('failed', { error: message, timings: { ...job.timings, totalMs: Math.round(performance.now() - t0) } });
      events.emit('job.failed', 'error', `Job failed: ${message}`, { jobId, data: { stage: 'failed' } });
    }
  }
}
