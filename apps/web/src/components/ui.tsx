import { useState, type ReactNode } from 'react';
import { explorerAddressUrl, explorerTxUrl } from '@zkinfer/client';
import { EXPLORER_RPC } from '../lib/chain';
import { short, shortHash } from '../lib/format';
import { IconCheck, IconCopy, IconExternal } from './icons';

export function Spinner() {
  return <span className="spinner" role="status" aria-label="loading" />;
}

export function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="copy"
      title="Copy"
      aria-label="Copy to clipboard"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(value).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
    >
      {done ? <IconCheck size={13} /> : <IconCopy size={13} />}
    </button>
  );
}

/** A 32-byte commitment / hash rendered short, with copy. */
export function Hash({ value, title, copy = true }: { value: string | null | undefined; title?: string; copy?: boolean }) {
  if (!value) return <span className="faint">—</span>;
  return (
    <span className="row" style={{ gap: 2, display: 'inline-flex' }} title={title ?? value}>
      <span className="hash">{shortHash(value)}</span>
      {copy && <CopyButton value={value} />}
    </span>
  );
}

export function Addr({ value, explorer = true }: { value: string | null | undefined; explorer?: boolean }) {
  if (!value) return <span className="faint">—</span>;
  return (
    <span className="row" style={{ gap: 2, display: 'inline-flex' }} title={value}>
      {explorer ? (
        <a className="link mono" href={explorerAddressUrl(value, EXPLORER_RPC)} target="_blank" rel="noreferrer">
          {short(value, 4, 4)}
        </a>
      ) : (
        <span className="mono">{short(value, 4, 4)}</span>
      )}
      <CopyButton value={value} />
    </span>
  );
}

export function TxLink({ signature, label }: { signature: string | null | undefined; label?: string }) {
  if (!signature) return <span className="faint">—</span>;
  return (
    <a className="link mono" href={explorerTxUrl(signature, EXPLORER_RPC)} target="_blank" rel="noreferrer" title={signature}>
      {label ?? short(signature, 6, 4)}
      <IconExternal size={12} />
    </a>
  );
}

export function Badge({ tone, children }: { tone?: 'ok' | 'bad' | 'warn' | 'user' | 'provider' | 'chain'; children: ReactNode }) {
  return <span className={`badge ${tone ?? ''}`}>{children}</span>;
}

export function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: 'ok' | 'bad' }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className={`stat-value ${tone ?? ''}`}>{value}</div>
    </div>
  );
}

export function Panel({
  persona,
  icon,
  eyebrow,
  title,
  sub,
  actions,
  children,
  className,
}: {
  persona: 'user' | 'provider' | 'chain';
  icon: ReactNode;
  eyebrow: string;
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className ?? ''}`}>
      <header className="panel-head">
        <div className={`persona ${persona}`}>{icon}</div>
        <div className="grow">
          <div className={`eyebrow ${persona}`}>{eyebrow}</div>
          <h2>{title}</h2>
          {sub && <div className="sub">{sub}</div>}
        </div>
        {actions}
      </header>
      <div className="panel-body">{children}</div>
    </section>
  );
}
