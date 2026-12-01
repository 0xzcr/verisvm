import { useEffect, useState } from 'react';
import { IconAlert, IconMoon, IconSun, IconX } from './components/icons';
import { useStore } from './lib/store';
import { DemoPage } from './pages/DemoPage';
import { HowItWorksPage } from './pages/HowItWorksPage';
import { LedgerPage } from './pages/LedgerPage';

type Tab = 'demo' | 'ledger' | 'how';
const TABS: { id: Tab; label: string }[] = [
  { id: 'demo', label: 'Live demo' },
  { id: 'ledger', label: 'Solana ledger' },
  { id: 'how', label: 'How it works' },
];

const tabFromHash = (): Tab => {
  const h = window.location.hash.replace('#', '');
  return (TABS.some((t) => t.id === h) ? h : 'demo') as Tab;
};

function useTheme() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return (localStorage.getItem('zkinfer.theme') as 'dark' | 'light') ?? 'dark';
    } catch {
      return 'dark';
    }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('zkinfer.theme', theme);
    } catch {
      /* ignore */
    }
  }, [theme]);
  return [theme, () => setTheme(theme === 'dark' ? 'light' : 'dark')] as const;
}

export function App() {
  const s = useStore();
  const [tab, setTab] = useState<Tab>(tabFromHash);
  const [theme, toggleTheme] = useTheme();

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const proversUp = s.admin?.provers.filter((p) => p.status !== 'down').length ?? 0;
  const proversTotal = s.admin?.provers.length ?? 0;

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#demo" onClick={() => setTab('demo')}>
          <span className="brand-mark">zk</span>
          <span>
            <div className="brand-name">zkInfer</div>
            <div className="brand-tag">Verifiable AI inference on Solana</div>
          </span>
        </a>
        <nav className="tabs" aria-label="Sections">
          {TABS.map((t) => (
            <a
              key={t.id}
              href={`#${t.id}`}
              className={`tab ${tab === t.id ? 'active' : ''}`}
              style={{ textDecoration: 'none' }}
              aria-current={tab === t.id ? 'page' : undefined}
            >
              {t.label}
            </a>
          ))}
        </nav>
        <div className="topbar-right">
          <span className="status-pill" title="Solana RPC (localnet)">
            <span className={`dot ${s.rpcUp ? 'ok' : 'bad'}`} />
            Solana localnet {s.slot != null ? `· slot ${s.slot.toString()}` : ''}
          </span>
          <span className="status-pill" title="Provider gateway">
            <span className={`dot ${s.gatewayUp ? 'ok' : 'bad'}`} />
            Gateway
          </span>
          <span className="status-pill" title="Prover nodes online">
            <span className={`dot ${proversTotal && proversUp === proversTotal ? 'ok' : proversUp ? 'warn' : 'bad'}`} />
            Provers {proversUp}/{proversTotal}
          </span>
          <button className="icon-btn" onClick={toggleTheme} aria-label="Toggle colour theme" title="Toggle theme">
            {theme === 'dark' ? <IconSun size={16} /> : <IconMoon size={16} />}
          </button>
        </div>
      </header>

      <main className="page">
        {!s.rpcUp && (
          <div className="banner bad">
            <IconAlert size={16} />
            <span className="grow">
              Can’t reach the Solana RPC on localhost:8899. Start the stack with <code>npm run dev</code>.
            </span>
          </div>
        )}
        {s.rpcUp && !s.gatewayUp && (
          <div className="banner warn">
            <IconAlert size={16} />
            <span className="grow">The provider gateway (localhost:8787) is offline or still starting.</span>
          </div>
        )}
        {s.error && (
          <div className="banner bad">
            <IconAlert size={16} />
            <span className="grow">{s.error}</span>
            <button className="copy" onClick={s.clearError} aria-label="Dismiss">
              <IconX size={14} />
            </button>
          </div>
        )}

        {tab === 'demo' && <DemoPage />}
        {tab === 'ledger' && <LedgerPage />}
        {tab === 'how' && <HowItWorksPage />}
      </main>
      <footer className="footer">
        zkInfer · Groth16 proofs of model identity, verified by a Solana program · localnet demo, burner keys only
      </footer>
    </div>
  );
}
