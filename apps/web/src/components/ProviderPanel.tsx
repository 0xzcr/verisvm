import { useEffect, useRef } from 'react';
import { BEHAVIORS, type ProviderBehavior } from '@zkinfer/core';
import { useStore } from '../lib/store';
import { clock, ms, num, sol } from '../lib/format';
import { IconCpu, IconLock, IconServer } from './icons';
import { Addr, Badge, Hash, Panel, Spinner, Stat } from './ui';

const ORDER: ProviderBehavior[] = ['honest', 'substitute', 'forge', 'tamper', 'replay'];

export function ProviderPanel() {
  const s = useStore();
  const p = s.provider;
  const behavior = s.admin?.behavior ?? 'honest';

  return (
    <Panel
      className="provider-col"
      persona="provider"
      icon={<IconServer size={18} />}
      eyebrow="AI provider · provider side"
      title={s.admin?.provider.name ?? 'Provider console'}
      sub="Runs models, proves every inference, gets paid on-chain"
      actions={
        <Badge tone={behavior === 'honest' ? 'ok' : 'warn'}>{behavior === 'honest' ? 'Honest' : 'Dishonest'}</Badge>
      }
    >
      {/* Economics straight from the provider's on-chain account */}
      <div>
        <h3 className="section-title" style={{ marginBottom: 8 }}>
          On-chain reputation <span className="grow" />
          <Addr value={s.config?.provider.address} />
        </h3>
        <div className="stats">
          <Stat label="Verified" value={p ? num(p.verifiedCount) : '—'} tone="ok" />
          <Stat label="Rejected" value={p ? num(p.rejectedCount) : '—'} tone={p && p.rejectedCount > 0n ? 'bad' : undefined} />
          <Stat label="Earned" value={p ? `${sol(p.totalEarnedLamports, 3)}` : '—'} />
          <Stat label="Bond" value={p ? `${sol(p.bondLamports, 3)}` : '—'} />
          <Stat label="Slashed" value={p ? `${sol(p.totalSlashedLamports, 3)}` : '—'} tone={p && p.totalSlashedLamports > 0n ? 'bad' : undefined} />
        </div>
        <div className="tiny faint" style={{ marginTop: 6 }}>Amounts in SOL · bond is slashed 2× the price for every rejected proof</div>
      </div>

      {/* Models */}
      <div>
        <h3 className="section-title" style={{ marginBottom: 8 }}>
          Models served
        </h3>
        <div className="model-list">
          {s.catalog.map((m) => {
            const onChain = s.models.find((x) => x.modelId === m.id);
            const busy = s.busy[`register:${m.id}`];
            return (
              <div key={m.id} className="card">
                <div className="row">
                  <span className="strong">
                    {m.name} <span className="muted small">v{m.version}</span>
                  </span>
                  <Badge tone={m.tier === 'premium' ? 'user' : undefined}>{m.id === 'digits-pro' ? 'Model X' : 'Model Y'}</Badge>
                  <span className="grow" />
                  <span className="price small">{sol(m.priceLamports)} SOL</span>
                </div>
                <div className="row wrap small muted" style={{ marginTop: 6 }}>
                  <span className="row" style={{ gap: 6 }}>
                    <IconLock size={13} /> <Hash value={m.commitment} />
                  </span>
                  <span>· {m.metrics.parameters.toLocaleString('en-US')} params · {(m.metrics.testAccuracyInt * 100).toFixed(1)}% acc.</span>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  {onChain ? (
                    <Badge tone="ok">Registered · slot {onChain.registeredSlot.toString()}</Badge>
                  ) : (
                    <>
                      <Badge>Not on-chain</Badge>
                      <span className="grow" />
                      <button className="btn sm provider" disabled={busy || !s.gatewayUp} onClick={() => void s.registerModel(m.id)}>
                        {busy ? <Spinner /> : null} Register on Solana
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
          {!s.catalog.length && <div className="empty">Gateway offline</div>}
        </div>
      </div>

      {/* Behaviour switch */}
      <div>
        <h3 className="section-title" style={{ marginBottom: 8 }}>
          Provider behaviour <span className="grow" />
          <span className="tiny faint" style={{ textTransform: 'none', letterSpacing: 0 }}>
            simulate a cheater
          </span>
        </h3>
        <div className="behaviors" role="radiogroup" aria-label="Provider behaviour">
          {ORDER.map((id) => {
            const b = BEHAVIORS[id];
            return (
              <button
                key={id}
                role="radio"
                aria-checked={behavior === id}
                className={`behavior ${id} ${behavior === id ? 'active' : ''}`}
                onClick={() => void s.setBehavior(id)}
                disabled={s.busy.behavior}
              >
                <span className="radio" />
                <span>
                  <span className="behavior-title">
                    {b.title}
                    {id !== 'honest' && <Badge tone="warn">attack</Badge>}
                  </span>
                  <span className="behavior-desc">{b.attack}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <ProverCluster />
      <EventLog />
    </Panel>
  );
}

function ProverCluster() {
  const s = useStore();
  const provers = s.admin?.provers ?? [];
  return (
    <div>
      <h3 className="section-title" style={{ marginBottom: 8 }}>
        <IconCpu size={13} /> Prover cluster <span className="grow" />
        <span className="tiny faint" style={{ textTransform: 'none', letterSpacing: 0 }}>
          stateless · scale horizontally
        </span>
      </h3>
      <div className="provers">
        {provers.map((n) => (
          <div key={n.url} className={`prover ${n.status}`}>
            <div className="row">
              <span className={`dot ${n.status === 'down' ? 'bad' : n.status === 'busy' ? 'warn pulse' : 'ok'}`} />
              <span className="strong small">{n.id}</span>
            </div>
            <div className="tiny muted" style={{ marginTop: 3 }}>
              {n.status === 'down' ? 'offline' : `${n.completed} proofs · avg ${ms(n.avgMs)}`}
            </div>
            {n.status === 'busy' && (
              <div className="prover-bar">
                <span />
              </div>
            )}
          </div>
        ))}
        {!provers.length && <div className="empty small">No prover nodes</div>}
      </div>
    </div>
  );
}

function EventLog() {
  const s = useStore();
  const box = useRef<HTMLDivElement>(null);
  const events = s.events.filter((e) => !e.type.startsWith('prover.')).slice(-60);
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [events.length]);
  return (
    <div>
      <h3 className="section-title" style={{ marginBottom: 8 }}>
        Live gateway log
      </h3>
      <div className="log card" ref={box} aria-live="polite">
        {events.length === 0 && <span className="muted small">Waiting for events…</span>}
        {events.map((e) => (
          <div key={e.id} className={`log-line ${e.level}`}>
            <span className="log-time">{clock(e.ts)}</span>
            <span className="log-msg">
              {e.jobId && <span className="log-job">{e.jobId.slice(4)}</span>}
              {e.message}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
