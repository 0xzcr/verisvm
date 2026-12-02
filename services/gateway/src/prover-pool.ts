import type { CircuitInput, SnarkjsProof } from '@zkinfer/core';
import type { EventHub } from './events.js';

export interface ProverNode {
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
  lastSeen: number | null;
}

export interface ProveResult {
  proof: SnarkjsProof;
  publicSignals: string[];
  node: string;
  witnessMs: number;
  provingMs: number;
}

/**
 * Least-loaded balancing over stateless prover nodes, with health polling and failover.
 * Horizontal scaling = start more `@zkinfer/prover` processes and list them in PROVER_URLS.
 */
export class ProverPool {
  private nodes = new Map<string, ProverNode>();
  private timer: NodeJS.Timeout;

  constructor(
    urls: string[],
    private readonly events: EventHub,
  ) {
    for (const url of urls) {
      this.nodes.set(url, {
        url,
        id: new URL(url).host,
        status: 'down',
        queued: 0,
        inFlight: 0,
        completed: 0,
        failed: 0,
        avgMs: null,
        lastMs: null,
        currentJob: null,
        lastSeen: null,
      });
    }
    this.timer = setInterval(() => void this.refresh(), 1000);
    void this.refresh();
  }

  async refresh(): Promise<void> {
    await Promise.all(
      [...this.nodes.values()].map(async (node) => {
        try {
          const res = await fetch(`${node.url}/health`, { signal: AbortSignal.timeout(900) });
          const h = (await res.json()) as Partial<ProverNode> & { status: 'idle' | 'busy' };
          const wasDown = node.status === 'down';
          Object.assign(node, {
            id: h.id ?? node.id,
            status: h.status,
            queued: h.queued ?? 0,
            completed: h.completed ?? 0,
            failed: h.failed ?? 0,
            avgMs: h.avgMs ?? null,
            lastMs: h.lastMs ?? null,
            currentJob: h.currentJob ?? null,
            lastSeen: Date.now(),
          });
          if (wasDown) this.events.emit('prover.up', 'info', `Prover node ${node.id} is online`);
        } catch {
          if (node.status !== 'down') this.events.emit('prover.down', 'warn', `Prover node ${node.id} is unreachable`);
          node.status = 'down';
        }
      }),
    );
  }

  snapshot(): ProverNode[] {
    return [...this.nodes.values()].map((n) => ({ ...n }));
  }

  private pick(exclude: Set<string>): ProverNode | undefined {
    const live = [...this.nodes.values()].filter((n) => n.status !== 'down' && !exclude.has(n.url));
    live.sort((a, b) => a.inFlight + a.queued - (b.inFlight + b.queued) || a.completed - b.completed);
    return live[0];
  }

  async prove(input: CircuitInput, jobId: string, onPick?: (node: ProverNode) => void): Promise<ProveResult> {
    const tried = new Set<string>();
    for (;;) {
      const node = this.pick(tried);
      if (!node) throw new Error(tried.size ? 'all prover nodes failed' : 'no prover nodes are online');
      tried.add(node.url);
      onPick?.(node);
      node.inFlight++;
      try {
        const res = await fetch(`${node.url}/prove`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input, jobId }),
          signal: AbortSignal.timeout(120_000),
        });
        const body = (await res.json()) as ProveResult & { error?: string };
        if (!res.ok) throw new Error(body.error ?? `prover returned HTTP ${res.status}`);
        return body;
      } catch (e) {
        // Witness errors are deterministic: retrying elsewhere won't help.
        if (e instanceof Error && /Assert Failed|constraint|witness/i.test(e.message)) throw e;
        node.status = 'down';
        this.events.emit('prover.retry', 'warn', `Prover ${node.id} failed (${(e as Error).message}); retrying on another node`, {
          jobId,
        });
      } finally {
        node.inFlight--;
      }
    }
  }

  close(): void {
    clearInterval(this.timer);
  }
}
