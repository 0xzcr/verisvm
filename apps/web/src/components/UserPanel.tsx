import { softmax } from '@zkinfer/core';
import type { ModelView, VerificationCheck } from '@zkinfer/client';
import { useStore, type RunState } from '../lib/store';
import { sol } from '../lib/format';
import { DigitPad } from './DigitPad';
import { IconAlert, IconCheck, IconClock, IconLock, IconSend, IconShield, IconUser, IconX } from './icons';
import { Addr, Badge, Hash, Panel, Spinner } from './ui';

interface Props {
  selectedModel: ModelView | null;
  onSelectModel(id: string): void;
  features: number[] | null;
  onFeatures(f: number[] | null): void;
}

const PHASE_TEXT: Record<RunState['phase'], string> = {
  committing: 'Committing to your input…',
  escrowing: 'Escrowing payment on Solana…',
  submitting: 'Sending your input to the provider…',
  processing: 'Provider is running the model and proving it…',
  verifying: 'Verifying the proof in your browser…',
  done: 'Done',
  error: 'Failed',
};

export function UserPanel({ selectedModel, onSelectModel, features, onFeatures }: Props) {
  const s = useStore();
  const running = !!s.run && !['done', 'error'].includes(s.run.phase);
  const canRun = !!selectedModel && !!features && !!s.wallet && !running && s.gatewayUp && s.rpcUp && !!s.circuit;

  return (
    <Panel
      persona="user"
      icon={<IconUser size={18} />}
      eyebrow="Customer · client side"
      title="Your app"
      sub="Pays for a specific model and verifies every answer"
    >
      {/* Wallet */}
      <div className="card row">
        <div className="grow">
          <div className="tiny muted">Wallet (localnet burner)</div>
          <Addr value={s.wallet?.address} />
        </div>
        <div className="right">
          <div className="tiny muted">Balance</div>
          <div className="strong">{s.balance == null ? '—' : `${sol(s.balance, 3)} SOL`}</div>
        </div>
        <button className="btn sm" onClick={() => void s.airdrop()} disabled={s.funding || !s.wallet}>
          {s.funding ? <Spinner /> : 'Airdrop'}
        </button>
      </div>

      {/* Model picker */}
      <div>
        <h3 className="section-title" style={{ marginBottom: 8 }}>
          1 · Choose a model <span className="grow" />
          <span className="tiny faint" style={{ textTransform: 'none', letterSpacing: 0 }}>
            read from the on-chain registry
          </span>
        </h3>
        {s.models.length === 0 ? (
          <div className="empty">
            No models registered yet.
            <br />
            <span className="small">In the provider console, click “Register on Solana”.</span>
          </div>
        ) : (
          <div className="model-list">
            {s.models.map((m) => {
              const card = s.catalog.find((c) => c.id === m.modelId);
              const cardOk = s.cardChecks[m.modelId];
              return (
                <button
                  key={m.address}
                  className={`model-opt ${selectedModel?.address === m.address ? 'selected' : ''}`}
                  onClick={() => onSelectModel(m.modelId)}
                  disabled={running}
                >
                  <div className="row">
                    <span className="name">
                      {m.name} <span className="muted small">v{m.version}</span>
                    </span>
                    {card && <Badge tone={card.tier === 'premium' ? 'user' : undefined}>{card.tier}</Badge>}
                    <span className="grow" />
                    <span className="price">{sol(m.priceLamports)} SOL</span>
                  </div>
                  <div className="row wrap small muted">
                    <span className="row" style={{ gap: 6 }}>
                      <IconLock size={13} /> commitment <Hash value={m.commitment} copy={false} />
                    </span>
                    {card && <span>· {(card.metrics.testAccuracyInt * 100).toFixed(1)}% test acc.</span>}
                    {cardOk !== undefined && (
                      <span title="sha256(model card from the provider) vs metadata hash stored on-chain">
                        · card hash {cardOk ? <span style={{ color: 'var(--ok)' }}>✓ on-chain</span> : <span style={{ color: 'var(--bad)' }}>✗ mismatch</span>}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Input */}
      <div>
        <h3 className="section-title" style={{ marginBottom: 8 }}>
          2 · Your input
        </h3>
        <DigitPad features={features} samples={s.samples} onChange={(f) => onFeatures(f)} disabled={running} />
      </div>

      <button
        className="btn primary block"
        disabled={!canRun}
        onClick={() => selectedModel && features && void s.startRun(selectedModel, features)}
      >
        {running ? <Spinner /> : <IconSend size={16} />}
        {running
          ? PHASE_TEXT[s.run!.phase]
          : selectedModel
            ? `Pay ${sol(selectedModel.priceLamports)} SOL & run verified inference`
            : 'Run verified inference'}
      </button>
      {!features && selectedModel && <div className="tiny muted" style={{ marginTop: -6 }}>Draw a digit or pick a test digit first.</div>}

      {s.run && <RunResult run={s.run} />}
    </Panel>
  );
}

const CHECK_PLACEHOLDERS: VerificationCheck[] = [
  { id: 'proof', label: 'Zero-knowledge proof is valid', ok: null, detail: 'waiting for the proof…' },
  { id: 'model', label: 'Output came from the model you paid for', ok: null, detail: '' },
  { id: 'input', label: 'Proof is about your exact input', ok: null, detail: '' },
  { id: 'output', label: 'Returned answer matches the proven output', ok: null, detail: '' },
  { id: 'chain', label: 'Solana verifier agrees', ok: null, detail: '' },
];

function RunResult({ run }: { run: RunState }) {
  const s = useStore();
  const out = run.job?.output;
  const card = s.catalog.find((c) => c.id === run.model.modelId);
  const probs = out && card ? softmax(out.logits, card.quantization.scales.logit) : null;
  const report = run.report;
  const verified = report?.ok === true;
  const caught = run.phase === 'done' && !verified;
  const checks = report?.checks ?? CHECK_PLACEHOLDERS;

  return (
    <div className="result">
      <div className="result-head">
        <div className={`digit ${verified ? 'ok' : caught ? 'bad' : ''}`}>{out ? out.label : run.phase === 'error' ? '!' : <Spinner />}</div>
        <div className="grow">
          <div className="tiny muted">Answer returned by the provider</div>
          <div className="strong">
            {out ? `“It’s a ${out.label}” — claims ${run.model.name}` : PHASE_TEXT[run.phase]}
          </div>
          <div className="row" style={{ marginTop: 4 }}>
            {verified && (
              <Badge tone="ok">
                <IconShield size={12} /> Cryptographically verified
              </Badge>
            )}
            {caught && (
              <Badge tone="bad">
                <IconAlert size={12} /> Do not trust this answer
              </Badge>
            )}
            {run.phase === 'error' && <Badge tone="bad">{run.error}</Badge>}
          </div>
        </div>
      </div>

      {probs && (
        <div className="probs" aria-label="class probabilities">
          {probs.map((p, d) => (
            <div key={d} className={`prob ${d === out!.label ? 'top' : ''}`}>
              <span className="muted">{d}</span>
              <div className="prob-bar">
                <span style={{ width: `${Math.max(1, p * 100)}%` }} />
              </div>
              <span className="right muted">{(p * 100).toFixed(1)}%</span>
            </div>
          ))}
        </div>
      )}

      <div className="checks">
        {checks.map((c) => (
          <div key={c.id} className="check">
            <span className={`check-icon ${c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'wait'}`}>
              {c.ok === true ? <IconCheck size={13} /> : c.ok === false ? <IconX size={13} /> : <IconClock size={13} />}
            </span>
            <div>
              <div className="check-label">{c.label}</div>
              {c.detail && <div className="check-detail">{c.detail}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
