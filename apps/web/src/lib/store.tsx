import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { lamports, type KeyPairSigner } from '@solana/kit';
import * as snarkjs from 'snarkjs';
import {
  createEscrowedRequest,
  getCircuit,
  getProvider,
  getRequest,
  listModels,
  verifyInference,
  type CircuitView,
  type ModelView,
  type ProviderView,
  type RequestView,
  type VerificationReport,
} from '@zkinfer/client';
import {
  fieldToHex,
  inputCommitment,
  modelCardHashHex,
  randomFieldElement,
  type JobView,
  type ModelCard,
  type ProviderBehavior,
  type ProviderEvent,
  type SnarkjsProof,
} from '@zkinfer/core';
import { api, type AdminState, type CatalogModel, type CircuitInfo, type GatewayConfig, type Sample } from './api';
import { loadBurnerWallet, rpc } from './chain';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SOL = 1_000_000_000n;

export type RunPhase = 'committing' | 'escrowing' | 'submitting' | 'processing' | 'verifying' | 'done' | 'error';

export interface RunState {
  id: number;
  phase: RunPhase;
  /** What the provider console was set to (the audience sees it; a real customer wouldn't). */
  behavior: ProviderBehavior;
  model: ModelView;
  features: number[];
  nonce?: string;
  inputCommitment?: string;
  commitMs?: number;
  escrow?: { request: string; signature: string; slot: bigint; ms: number };
  job?: JobView;
  chainRequest?: RequestView | null;
  report?: VerificationReport;
  verifyMs?: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface Store {
  config: GatewayConfig | null;
  gatewayUp: boolean;
  rpcUp: boolean;
  slot: bigint | null;
  models: ModelView[];
  provider: ProviderView | null;
  circuit: CircuitView | null;
  catalog: CatalogModel[];
  cardChecks: Record<string, boolean>;
  samples: Sample[];
  circuitInfo: CircuitInfo | null;
  admin: AdminState | null;
  events: ProviderEvent[];
  wallet: KeyPairSigner | null;
  balance: bigint | null;
  funding: boolean;
  run: RunState | null;
  history: RunState[];
  busy: Record<string, boolean>;
  error: string | null;
  /** Current input + model selection (kept here so it survives tab switches). */
  features: number[] | null;
  selectedModelId: string;
  setFeatures(f: number[] | null): void;
  setSelectedModelId(id: string): void;
  refreshChain(): Promise<void>;
  startRun(model: ModelView, features: number[], behaviorHint?: ProviderBehavior): Promise<void>;
  setBehavior(b: ProviderBehavior): Promise<void>;
  registerModel(id: string): Promise<void>;
  airdrop(): Promise<void>;
  clearError(): void;
}

const StoreContext = createContext<Store | null>(null);

export function useStore(): Store {
  const s = useContext(StoreContext);
  if (!s) throw new Error('useStore outside <StoreProvider>');
  return s;
}

function usePolling(fn: () => Promise<void>, intervalMs: number, enabled = true) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await ref.current();
      } catch {
        /* surfaced through status flags */
      }
      if (!stopped) timer = setTimeout(tick, intervalMs);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [intervalMs, enabled]);
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<GatewayConfig | null>(null);
  const [gatewayUp, setGatewayUp] = useState(false);
  const [rpcUp, setRpcUp] = useState(false);
  const [slot, setSlot] = useState<bigint | null>(null);
  const [models, setModels] = useState<ModelView[]>([]);
  const [provider, setProvider] = useState<ProviderView | null>(null);
  const [circuit, setCircuit] = useState<CircuitView | null>(null);
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [samples, setSamples] = useState<Sample[]>([]);
  const [circuitInfo, setCircuitInfo] = useState<CircuitInfo | null>(null);
  const [admin, setAdmin] = useState<AdminState | null>(null);
  const [events, setEvents] = useState<ProviderEvent[]>([]);
  const [wallet, setWallet] = useState<KeyPairSigner | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [funding, setFunding] = useState(false);
  const [run, setRun] = useState<RunState | null>(null);
  const [history, setHistory] = useState<RunState[]>([]);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [features, setFeatures] = useState<number[] | null>(null);
  const [selectedModelId, setSelectedModelId] = useState('digits-pro');
  const runSeq = useRef(0);
  const fundingRef = useRef(false);
  const adminRef = useRef<AdminState | null>(null);
  adminRef.current = admin;

  // ---------------------------------------------------------------- wallet
  useEffect(() => {
    void loadBurnerWallet().then(setWallet);
  }, []);

  const airdrop = useCallback(async () => {
    if (!wallet || fundingRef.current) return;
    fundingRef.current = true;
    setFunding(true);
    try {
      const before = (await rpc.getBalance(wallet.address, { commitment: 'confirmed' }).send()).value;
      await rpc.requestAirdrop(wallet.address, lamports(5n * SOL), { commitment: 'confirmed' }).send();
      for (let i = 0; i < 40; i++) {
        const { value } = await rpc.getBalance(wallet.address, { commitment: 'confirmed' }).send();
        if (value > before) {
          setBalance(value);
          break;
        }
        await sleep(400);
      }
    } catch (e) {
      setError(`Airdrop failed: ${(e as Error).message}`);
    } finally {
      fundingRef.current = false;
      setFunding(false);
    }
  }, [wallet]);

  // ---------------------------------------------------------------- gateway (static data)
  usePolling(
    async () => {
      if (config && catalog.length && samples.length && circuitInfo) return;
      try {
        const [c, m, s, ci] = await Promise.all([api.config(), api.models(), api.samples(), api.circuit()]);
        setConfig(c);
        setCatalog([...m.models].sort((a, b) => Number(BigInt(b.priceLamports) - BigInt(a.priceLamports))));
        setSamples(s.samples);
        setCircuitInfo(ci);
        setGatewayUp(true);
      } catch {
        setGatewayUp(false);
      }
    },
    3000,
  );

  // ---------------------------------------------------------------- provider console state
  usePolling(async () => {
    try {
      setAdmin(await api.adminState());
      setGatewayUp(true);
    } catch {
      setGatewayUp(false);
    }
  }, 1000);

  // ---------------------------------------------------------------- chain state
  const byPriceDesc = (a: ModelView, b: ModelView) => Number(b.priceLamports - a.priceLamports);
  const refreshChain = useCallback(async () => {
    try {
      const sl = await rpc.getSlot({ commitment: 'confirmed' }).send();
      setSlot(sl);
      setRpcUp(true);
    } catch {
      setRpcUp(false);
      return;
    }
    if (config) {
      const [all, p] = await Promise.all([listModels(rpc), getProvider(rpc, config.provider.address as never)]);
      setModels(all.filter((m) => m.provider === config.provider.address).sort(byPriceDesc));
      setProvider(p);
      if (!circuit) setCircuit(await getCircuit(rpc, config.circuit.address as never));
    }
    if (wallet) {
      const { value } = await rpc.getBalance(wallet.address, { commitment: 'confirmed' }).send();
      setBalance(value);
      if (value < SOL && !fundingRef.current) void airdrop();
    }
  }, [config, circuit, wallet, airdrop]);
  usePolling(refreshChain, 1500);

  // Default input: a clear test-set "7", so the guided demo is one click per scenario.
  useEffect(() => {
    if (!features && samples.length) setFeatures((samples.find((x) => x.label === 7) ?? samples[0]).features);
  }, [samples, features]);

  // ---------------------------------------------------------------- live provider events (SSE)
  useEffect(() => {
    const es = new EventSource('/gw/v1/events');
    es.onmessage = (msg) => {
      try {
        const e = JSON.parse(msg.data) as ProviderEvent;
        setEvents((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e].slice(-400)));
      } catch {
        /* ignore malformed */
      }
    };
    return () => es.close();
  }, []);

  // The customer checks that each model card served by the provider hashes to the on-chain metadata hash.
  const cardChecks = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const card of catalog) {
      const onChain = models.find((m) => m.modelId === card.id);
      if (onChain) {
        const pure: ModelCard = {
          id: card.id,
          name: card.name,
          version: card.version,
          tier: card.tier,
          description: card.description,
          arch: card.arch,
          quantization: card.quantization,
          metrics: card.metrics,
          commitment: card.commitment,
        };
        out[card.id] = modelCardHashHex(pure) === onChain.metadataHash;
      }
    }
    return out;
  }, [catalog, models]);

  // ---------------------------------------------------------------- actions
  const withBusy = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy((b) => ({ ...b, [key]: true }));
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
    }
  }, []);

  const setBehavior = useCallback(
    (b: ProviderBehavior) =>
      withBusy('behavior', async () => {
        await api.setBehavior(b);
        setAdmin((a) => (a ? { ...a, behavior: b } : a));
      }),
    [withBusy],
  );

  const registerModel = useCallback(
    (id: string) =>
      withBusy(`register:${id}`, async () => {
        await api.registerModel(id);
        await refreshChain();
      }),
    [withBusy, refreshChain],
  );

  const startRun = useCallback(
    async (model: ModelView, features: number[], behaviorHint?: ProviderBehavior) => {
      if (!wallet) return;
      const id = ++runSeq.current;
      let state: RunState = {
        id,
        phase: 'committing',
        behavior: behaviorHint ?? adminRef.current?.behavior ?? 'honest',
        model,
        features,
        startedAt: Date.now(),
      };
      const set = (patch: Partial<RunState>) => {
        state = { ...state, ...patch };
        if (runSeq.current === id) setRun(state);
      };
      setRun(state);
      try {
        if (!circuit) throw new Error('verifying key not loaded from chain yet');
        const { value: bal } = await rpc.getBalance(wallet.address, { commitment: 'confirmed' }).send();
        if (bal < model.priceLamports + SOL / 100n) await airdrop();

        // 1. Commit to the input (locally, nothing leaves the browser yet).
        const t0 = performance.now();
        const nonce = randomFieldElement();
        const commitment = fieldToHex(inputCommitment(features, nonce));
        set({ nonce: nonce.toString(), inputCommitment: commitment, commitMs: performance.now() - t0, phase: 'escrowing' });

        // 2. Escrow the payment on Solana, bound to that commitment.
        const t1 = performance.now();
        const esc = await createEscrowedRequest({ rpc, user: wallet, model: model.address, features, nonce });
        set({
          escrow: { request: esc.request, signature: esc.signature, slot: esc.slot, ms: performance.now() - t1 },
          phase: 'submitting',
        });

        // 3. Send the input to the provider (off-chain).
        const accepted = await api.infer({ request: esc.request, model: model.modelId, features, nonce: esc.nonce });
        // The gateway records which behaviour actually handled the job: use that for the demo's labels.
        set({ job: accepted, behavior: accepted.behavior, phase: 'processing' });

        // 4. Follow the provider's job until the chain settles it.
        let job = accepted;
        const deadline = Date.now() + 120_000;
        while (!['verified', 'rejected', 'failed'].includes(job.stage)) {
          if (Date.now() > deadline) throw new Error('the provider did not settle the request in time');
          await sleep(250);
          job = await api.job(accepted.id);
          set({ job });
        }
        if (job.stage === 'failed' || !job.proof || !job.publicSignals || !job.output) {
          throw new Error(job.error ?? 'the provider failed to produce a proof');
        }
        const chainRequest = await getRequest(rpc, esc.request);
        set({ chainRequest, phase: 'verifying' });

        // 5. Verify everything independently, in this browser.
        const t2 = performance.now();
        const report = await verifyInference({
          proof: job.proof as SnarkjsProof,
          publicSignals: job.publicSignals,
          features,
          nonce: esc.nonce,
          output: job.output,
          paidModel: model,
          registry: models,
          verifyingKey: circuit.verifyingKey,
          request: chainRequest,
          groth16Verify: (vk, signals, proof) => snarkjs.groth16.verify(vk, signals, proof),
        });
        set({ report, verifyMs: performance.now() - t2, phase: 'done', finishedAt: Date.now() });
      } catch (e) {
        set({ phase: 'error', error: (e as Error).message, finishedAt: Date.now() });
      } finally {
        setHistory((h) => [state, ...h.filter((r) => r.id !== id)].slice(0, 30));
        void refreshChain(); // show the settlement (reputation, bond, balances) immediately
      }
    },
    [wallet, circuit, models, airdrop, refreshChain],
  );

  const value: Store = {
    config,
    gatewayUp,
    rpcUp,
    slot,
    models,
    provider,
    circuit,
    catalog,
    cardChecks,
    samples,
    circuitInfo,
    admin,
    events,
    wallet,
    balance,
    funding,
    run,
    history,
    busy,
    error,
    features,
    selectedModelId,
    setFeatures,
    setSelectedModelId,
    refreshChain,
    startRun,
    setBehavior,
    registerModel,
    airdrop,
    clearError: () => setError(null),
  };
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}
