import type { ReactNode } from 'react';
import { BEHAVIORS, REJECT_REASON_TEXT, type JobStage } from '@zkinfer/core';
import { useStore, type RunState } from '../lib/store';
import { ms, num, short, sol } from '../lib/format';
import {
  IconAlert,
  IconChain,
  IconCheck,
  IconCoins,
  IconCpu,
  IconEye,
  IconHash,
  IconLayers,
  IconLock,
  IconServer,
  IconShield,
  IconShieldX,
  IconUser,
  IconX,
} from './icons';
import { Badge, Hash, Spinner, TxLink } from './ui';

type Lane = 'user' | 'provider' | 'chain';
type Status = 'idle' | 'active' | 'done' | 'failed' | 'warn';

interface Step {
  key: string;
  lane: Lane;
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  meta?: ReactNode;
  status: Status;
  highlight?: boolean;
}

const LANE_NAME: Record<Lane, string> = { user: 'Customer', provider: 'Provider', chain: 'Solana' };
const MODE_SHORT: Record<string, string> = {
  honest: 'Honest',
  substitute: 'Substitution',
  forge: 'Forged',
  tamper: 'Tampered',
  replay: 'Replay',
};
const RANK: Record<JobStage, number> = {
  received: 0,
  validated: 1,
  inferring: 2,
  proving: 3,
  proved: 4,
  submitting: 5,
  verified: 6,
  rejected: 6,
  failed: 6,
};

function buildSteps(run: RunState | null, constraints: number | null, nameOf: (id: string) => string): Step[] {
  const job = run?.job;
  const rank = job ? RANK[job.stage] : -1;
  const failed = run?.phase === 'error';
  const behavior = run?.behavior ?? 'honest';
  const servedOther = job?.internal && job.internal.servedModel !== run?.model.modelId;
  const replayed = job?.prover === 'cache';
  const at = (cond: boolean, active: boolean): Status => (cond ? 'done' : active ? (failed ? 'failed' : 'active') : 'idle');

  const steps: Step[] = [
    {
      key: 'commit',
      lane: 'user',
      icon: <IconHash size={15} />,
      title: 'Commit to your input',
      detail: run?.inputCommitment ? (
        <>
          Poseidon(64 features ‖ secret nonce) = <Hash value={run.inputCommitment} /> — only this goes on-chain
        </>
      ) : (
        'A blinded commitment hides the input but pins it down'
      ),
      meta: run?.commitMs != null ? ms(run.commitMs) : undefined,
      status: run ? at(run.inputCommitment != null, run.phase === 'committing') : 'idle',
    },
    {
      key: 'escrow',
      lane: 'chain',
      icon: <IconLock size={15} />,
      title: 'Escrow the payment',
      detail: run?.escrow ? (
        <>
          {sol(run.model.priceLamports)} SOL locked in request <span className="mono">{short(run.escrow.request)}</span>, bound to the commitment ·{' '}
          <TxLink signature={run.escrow.signature} />
        </>
      ) : (
        'user_create_request: the provider only gets paid for a proof about this input'
      ),
      meta: run?.escrow ? ms(run.escrow.ms) : undefined,
      status: run ? at(!!run.escrow, run.phase === 'escrowing') : 'idle',
    },
    {
      key: 'received',
      lane: 'provider',
      icon: <IconServer size={15} />,
      title: 'Provider accepts the request',
      detail: 'Re-reads the escrow on Solana and checks the input against the commitment',
      status: !run ? 'idle' : at(rank >= 1, run.phase === 'submitting' || rank === 0),
    },
    {
      key: 'inference',
      lane: 'provider',
      icon: <IconCpu size={15} />,
      title: (
        <>
          Run the model {servedOther && !replayed && <Badge tone="warn"><IconEye size={11} /> hidden from you</Badge>}
        </>
      ),
      detail: replayed ? (
        <span className="secret">Skipped: no model was run for this request</span>
      ) : job?.internal && job.output ? (
        servedOther ? (
          <span className="secret">
            Secretly ran {nameOf(job.internal.servedModel)} instead of {run!.model.name} → label {job.internal.trueLabel}
          </span>
        ) : (
          <>
            {run!.model.name} → label {job.internal.trueLabel}
            {job.internal.trueLabel !== job.output.label && (
              <span className="secret"> (will report {job.output.label})</span>
            )}
          </>
        )
      ) : (
        'Quantized int8 MLP, 64 → 32 → 10'
      ),
      meta: job?.timings.inferenceMs != null ? ms(job.timings.inferenceMs) : undefined,
      status: !run ? 'idle' : servedOther || replayed ? (rank >= 3 || replayed ? 'warn' : 'active') : at(rank >= 3, rank === 2),
    },
    {
      key: 'prove',
      lane: 'provider',
      icon: <IconLayers size={15} />,
      title: 'Generate the zero-knowledge proof',
      detail: replayed ? (
        <span className="secret">Replayed a cached proof from an earlier request</span>
      ) : (
        <>
          Groth16 / BN254{constraints ? ` · ${num(constraints)} constraints` : ''} · 256-byte proof
          {job?.prover && job.prover !== 'cache' ? ` · ${job.prover}` : ''}
        </>
      ),
      meta:
        job?.timings.provingMs != null ? ms((job.timings.witnessMs ?? 0) + job.timings.provingMs) : rank === 3 ? <Spinner /> : undefined,
      status: !run ? 'idle' : replayed ? 'warn' : at(rank >= 4, rank === 3),
    },
  ];

  if (behavior === 'forge' || behavior === 'tamper') {
    steps.push({
      key: 'tamper',
      lane: 'provider',
      icon: <IconAlert size={15} />,
      title: (
        <>
          Tamper with the public signals <Badge tone="warn"><IconEye size={11} /> hidden from you</Badge>
        </>
      ),
      detail:
        behavior === 'forge' ? (
          <span className="secret">Overwrites the proof’s model commitment with {run?.model.name}’s registered one</span>
        ) : (
          <span className="secret">Rewrites the proven label to a different digit</span>
        ),
      status: rank >= 5 ? 'warn' : 'idle',
    });
  }

  const verdict = job?.verdict;
  steps.push(
    {
      key: 'verify',
      lane: 'chain',
      icon: <IconShield size={15} />,
      title: 'Verify the proof on Solana',
      detail: verdict ? (
        verdict.status === 'Verified' ? (
          <>
            Commitments match the registry + escrow; alt_bn128 pairing check passed · <TxLink signature={job?.txSignature} />
          </>
        ) : (
          <>
            <strong>{REJECT_REASON_TEXT[verdict.reason]}</strong> · <TxLink signature={job?.txSignature} />
          </>
        )
      ) : (
        'provider_submit_proof: registry commitment, input commitment, Groth16 pairing'
      ),
      meta: job?.computeUnits ? `${num(job.computeUnits)} CU` : rank === 5 ? <Spinner /> : undefined,
      status: !run ? 'idle' : verdict ? (verdict.status === 'Verified' ? 'done' : 'failed') : at(false, rank === 5),
      highlight: verdict?.status === 'Verified',
    },
    {
      key: 'settle',
      lane: 'chain',
      icon: <IconCoins size={15} />,
      title: 'Settle the escrow',
      detail: !verdict ? (
        'Pays the provider only for a valid proof; otherwise refunds + slashes'
      ) : verdict.status === 'Verified' ? (
        `${sol(run!.model.priceLamports)} SOL released to the provider`
      ) : (
        `${sol(run!.model.priceLamports)} SOL refunded to you + ${sol(run!.chainRequest?.slashedLamports ?? run!.model.priceLamports * 2n)} SOL slashed from the provider’s bond`
      ),
      status: !verdict ? 'idle' : verdict.status === 'Verified' ? 'done' : 'failed',
      highlight: verdict?.status === 'Verified',
    },
    {
      key: 'client',
      lane: 'user',
      icon: <IconUser size={15} />,
      title: 'Verify independently in your browser',
      detail: run?.report ? (
        `${run.report.checks.filter((c) => c.ok === true).length}/${run.report.checks.length} checks passed` +
        (run.report.provenModel && run.report.provenModel.modelId !== run.model.modelId
          ? ` — the proof identifies ${run.report.provenModel.name} as the model that actually ran`
          : '')
      ) : (
        'snarkjs + the verifying key read from Solana; no trust in the provider'
      ),
      meta: run?.verifyMs != null ? ms(run.verifyMs) : undefined,
      status: !run ? 'idle' : run.report ? (run.report.ok ? 'done' : 'failed') : at(false, run.phase === 'verifying'),
      highlight: run?.report?.ok,
    },
  );
  return steps;
}

function StepIcon({ status, lane, icon }: { status: Status; lane: Lane; icon: ReactNode }) {
  if (status === 'active') return <span className={`tstep-icon ${lane}`}><Spinner /></span>;
  if (status === 'failed') return <span className="tstep-icon" style={{ background: 'var(--bad)', color: '#fff' }}><IconX size={15} /></span>;
  if (status === 'warn') return <span className="tstep-icon" style={{ background: 'var(--warn)', color: '#111' }}><IconAlert size={15} /></span>;
  if (status === 'done') return <span className={`tstep-icon ${lane}`}><IconCheck size={15} /></span>;
  return <span className={`tstep-icon ${lane}`}>{icon}</span>;
}

export function Verdict({ run }: { run: RunState | null }) {
  if (!run) {
    return (
      <div className="verdict pending">
        <div className="verdict-icon"><IconChain size={22} /></div>
        <div>
          <div className="verdict-title">Ready</div>
          <div className="verdict-sub">Pick a model and an input, then run a verified inference. Flip the provider to a cheating mode to see it caught.</div>
        </div>
      </div>
    );
  }
  if (run.phase === 'error') {
    return (
      <div className="verdict bad">
        <div className="verdict-icon"><IconX size={22} /></div>
        <div>
          <div className="verdict-title">Request failed</div>
          <div className="verdict-sub">{run.error}</div>
        </div>
      </div>
    );
  }
  if (run.phase !== 'done' || !run.report) {
    return (
      <div className="verdict pending">
        <div className="verdict-icon"><Spinner /></div>
        <div>
          <div className="verdict-title">Verifying…</div>
          <div className="verdict-sub">Following the request through the provider and the Solana verifier</div>
        </div>
      </div>
    );
  }
  const reason = run.chainRequest?.rejectReason;
  if (run.report.ok) {
    return (
      <div className="verdict ok">
        <div className="verdict-icon"><IconShield size={22} /></div>
        <div>
          <div className="verdict-title">
            Verified: {run.model.name} provably answered “{run.job?.output?.label}”
          </div>
          <div className="verdict-sub">
            Checked by the Solana program ({num(run.job?.computeUnits)} CU) and again in your browser. The provider was paid.
          </div>
        </div>
      </div>
    );
  }
  const proven = run.report.provenModel;
  return (
    <div className="verdict bad">
      <div className="verdict-icon"><IconShieldX size={22} /></div>
      <div>
        <div className="verdict-title">Cheating caught: {BEHAVIORS[run.behavior].title.toLowerCase()}</div>
        <div className="verdict-sub">
          {reason && reason !== 'None' ? REJECT_REASON_TEXT[reason] : 'Verification failed'}
          {proven && proven.modelId !== run.model.modelId ? ` (the proof is for ${proven.name})` : ''}. You were refunded and
          compensated from the provider’s bond.
        </div>
      </div>
    </div>
  );
}

export function ProtocolTrace() {
  const s = useStore();
  const nameOf = (id: string) => s.catalog.find((c) => c.id === id)?.name ?? id;
  const steps = buildSteps(s.run, s.circuitInfo?.constraints ?? null, nameOf);
  return (
    <section className="panel trace-col">
      <header className="panel-head">
        <div className="persona chain"><IconChain size={18} /></div>
        <div className="grow">
          <div className="eyebrow chain">Protocol trace · live</div>
          <h2>What happens to one request</h2>
          <div className="sub">Customer, provider and Solana: each step as it happens, including what the provider hides</div>
        </div>
      </header>
      <div className="panel-body">
        <Verdict run={s.run} />
        <div className="lanes">
          {(['user', 'provider', 'chain'] as Lane[]).map((l) => (
            <div key={l} className={`lane-head ${l}`}>{LANE_NAME[l]}</div>
          ))}
        </div>
        <div className="trace">
          {steps.map((st) => (
            <div key={st.key} className={`tstep ${st.status} ${st.highlight ? 'highlight' : ''}`}>
              <StepIcon status={st.status} lane={st.lane} icon={st.icon} />
              <div style={{ minWidth: 0 }}>
                <div className="tstep-title">
                  <span className={`lane-tag ${st.lane}`}>{LANE_NAME[st.lane]}</span> {st.title}
                </div>
                {st.detail && <div className="tstep-detail">{st.detail}</div>}
              </div>
              <div className="tstep-meta">{st.meta}</div>
            </div>
          ))}
        </div>
        <RunHistory />
      </div>
    </section>
  );
}

function RunHistory() {
  const s = useStore();
  const done = s.history.filter((r) => r.phase === 'done' || r.phase === 'error');
  if (!done.length) return null;
  return (
    <div>
      <h3 className="section-title" style={{ marginBottom: 8 }}>Recent requests</h3>
      <div className="table-wrap">
        <table className="compact">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Paid for</th>
              <th>Answer</th>
              <th>On-chain verdict</th>
              <th className="right">Time</th>
            </tr>
          </thead>
          <tbody>
            {done.slice(0, 8).map((r) => {
              const v = r.chainRequest;
              return (
                <tr key={r.id}>
                  <td>{MODE_SHORT[r.behavior] ?? r.behavior}</td>
                  <td>{r.model.name}</td>
                  <td>{r.job?.output?.label ?? '—'}</td>
                  <td>
                    {r.phase === 'error' ? (
                      <Badge tone="bad">error</Badge>
                    ) : v?.status === 'Verified' ? (
                      <Badge tone="ok">Verified</Badge>
                    ) : (
                      <Badge tone="bad">{v?.rejectReason ?? v?.status}</Badge>
                    )}
                  </td>
                  <td className="right muted">{r.finishedAt ? ms(r.finishedAt - r.startedAt) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
