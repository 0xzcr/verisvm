import { BEHAVIORS, type ProviderBehavior } from '@zkinfer/core';
import type { ModelView } from '@zkinfer/client';
import { useStore } from '../lib/store';
import { IconCheck, IconPlay, IconX } from './icons';
import { Spinner } from './ui';

interface Props {
  premium: ModelView | null;
  ensureFeatures(): number[] | null;
  onSelectModel(id: string): void;
}

const ATTACKS: ProviderBehavior[] = ['honest', 'substitute', 'forge', 'tamper', 'replay'];

/** One-click guided demo: register, then run the honest path and each attack in turn. */
export function ScenarioBar({ premium, ensureFeatures, onSelectModel }: Props) {
  const s = useStore();
  const running = !!s.run && !['done', 'error'].includes(s.run.phase);
  const registered = s.catalog.length > 0 && s.catalog.every((c) => s.models.some((m) => m.modelId === c.id));
  const registering = Object.entries(s.busy).some(([k, v]) => k.startsWith('register:') && v);

  const lastOutcome = (b: ProviderBehavior) => s.history.find((r) => r.behavior === b && r.phase === 'done');

  const play = async (b: ProviderBehavior) => {
    if (!premium || running) return;
    const features = ensureFeatures();
    if (!features) return;
    onSelectModel(premium.modelId);
    if (s.admin?.behavior !== b) await s.setBehavior(b);
    await s.startRun(premium, features, b);
  };

  return (
    <div className="scenarios" role="list" aria-label="Guided demo">
      <button
        role="listitem"
        className={`scenario ${registered ? '' : 'active'}`}
        onClick={() => s.catalog.forEach((c) => !s.models.some((m) => m.modelId === c.id) && void s.registerModel(c.id))}
        disabled={registered || registering || !s.gatewayUp}
      >
        <div className="scenario-top">
          <span className="scenario-step">1</span>
          <span className="scenario-title">Register Model X &amp; Y</span>
          <span className="scenario-result">
            {registering ? <Spinner /> : registered ? <IconCheck size={16} color="var(--ok)" /> : null}
          </span>
        </div>
        <span className="scenario-desc">Provider commits to each model’s weights on Solana (Poseidon hash, immutable)</span>
      </button>

      {ATTACKS.map((b, i) => {
        const info = BEHAVIORS[b];
        const last = lastOutcome(b);
        const caught = last && !last.report?.ok;
        const active = s.admin?.behavior === b;
        return (
          <button
            key={b}
            role="listitem"
            className={`scenario ${b} ${active ? 'active' : ''}`}
            onClick={() => void play(b)}
            disabled={!registered || running || !premium}
            title={info.caughtBy}
          >
            <div className="scenario-top">
              <span className="scenario-step">{i + 2}</span>
              <span className="scenario-title">{b === 'honest' ? 'Honest inference' : `Attack: ${info.title.toLowerCase()}`}</span>
              <span className="scenario-result">
              {running && active ? (
                <Spinner />
              ) : last ? (
                b === 'honest' ? (
                  last.report?.ok ? <IconCheck size={16} color="var(--ok)" /> : <IconX size={16} color="var(--bad)" />
                ) : caught ? (
                  <span className="badge ok">caught</span>
                ) : (
                  <span className="badge bad">missed</span>
                )
              ) : (
                <IconPlay size={14} color="var(--faint)" />
              )}
              </span>
            </div>
            <span className="scenario-desc">{b === 'honest' ? 'Run Model X and prove it: verified and paid' : info.attack}</span>
          </button>
        );
      })}
    </div>
  );
}
