/**
 * Thin client for the provider gateway. Nothing returned from here is trusted by the
 * customer-side flow: it is either checked against the chain or verified cryptographically.
 */
import type {
  BehaviorInfo,
  InferenceRequestBody,
  JobView,
  ModelCard,
  ProviderBehavior,
} from '@zkinfer/core';

export interface GatewayConfig {
  programId: string;
  rpcUrl: string;
  provider: { authority: string; address: string; name: string };
  circuit: { address: string; vkHash: string };
}

export interface CatalogModel extends ModelCard {
  cardHash: string;
  priceLamports: string;
  address: string;
}

export interface Sample {
  label: number;
  features: number[];
  liteAgrees: boolean;
}

export interface ProverNodeState {
  url: string;
  id: string;
  status: 'idle' | 'busy' | 'down';
  queued: number;
  inFlight: number;
  completed: number;
  failed: number;
  avgMs: number | null;
  lastMs: number | null;
  currentJob: string | null;
}

export interface AdminState {
  behavior: ProviderBehavior;
  behaviors: BehaviorInfo[];
  provider: { name: string; authority: string; address: string; walletLamports: string };
  provers: ProverNodeState[];
  jobs: JobView[];
  stats: { total: number; verified: number; rejected: number; failed: number; active: number };
}

export interface CircuitInfo {
  name: string;
  architecture: string;
  constraints: number;
  wires: number;
  publicSignals: number;
  vkHash: string;
  ptau: { file: string; power: number; source: string };
  benchmark?: { proveMs: number; verifyMs: number };
  files: { zkey: { size: number }; wasm: { size: number } };
  address: string;
}

async function gw<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch('/gw' + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* empty or non-JSON body */
  }
  if (!res.ok) throw new Error((body as { error?: string })?.error ?? `gateway returned HTTP ${res.status}`);
  return body as T;
}

export const api = {
  config: () => gw<GatewayConfig>('/v1/config'),
  models: () => gw<{ models: CatalogModel[] }>('/v1/models'),
  samples: () => gw<{ samples: Sample[] }>('/v1/samples'),
  circuit: () => gw<CircuitInfo>('/v1/circuit'),
  infer: (body: InferenceRequestBody) => gw<JobView>('/v1/inference', { method: 'POST', body: JSON.stringify(body) }),
  job: (id: string) => gw<JobView>(`/v1/jobs/${id}`),
  adminState: () => gw<AdminState>('/admin/state'),
  setBehavior: (behavior: ProviderBehavior) =>
    gw<{ behavior: ProviderBehavior }>('/admin/behavior', { method: 'POST', body: JSON.stringify({ behavior }) }),
  registerModel: (id: string) => gw<{ signature: string }>(`/admin/models/${id}/register`, { method: 'POST', body: '{}' }),
};
