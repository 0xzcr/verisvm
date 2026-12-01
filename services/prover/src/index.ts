/**
 * zkInfer prover node — stateless Groth16 proving over HTTP.
 *
 *   POST /prove   { input, jobId? }  ->  { proof, publicSignals, node, witnessMs, provingMs }
 *   GET  /health                     ->  load + latency stats (used by the gateway's balancer)
 *
 * Holds no keys and no user state: any number of identical nodes can sit behind the gateway
 * (or a queue). Each node proves one job at a time — snarkjs already parallelises the MSMs
 * across all cores — and queues the rest.
 */
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import * as snarkjs from 'snarkjs';
import { CIRCUIT, buildCircuitInput, type CircuitInput } from '@zkinfer/core';

const root = resolve(import.meta.dirname, '..', '..', '..');
const PORT = Number(process.env.PORT ?? 8801);
const HOST = process.env.HOST ?? '127.0.0.1';
const NODE_ID = process.env.PROVER_ID ?? `prover-${PORT}`;
const CIRCUIT_DIR = process.env.CIRCUIT_DIR ?? join(root, 'artifacts', 'circuit');

const wasm = new Uint8Array(readFileSync(join(CIRCUIT_DIR, 'zkinfer_mlp.wasm')));
const zkey = new Uint8Array(readFileSync(join(CIRCUIT_DIR, 'zkinfer_mlp_final.zkey')));
const vk = JSON.parse(readFileSync(join(CIRCUIT_DIR, 'verification_key.json'), 'utf8'));
const info = JSON.parse(readFileSync(join(CIRCUIT_DIR, 'circuit.json'), 'utf8'));

const stats = {
  startedAt: Date.now(),
  queued: 0,
  busy: false,
  completed: 0,
  failed: 0,
  totalProvingMs: 0,
  lastProvingMs: 0,
  currentJob: null as string | null,
};

let tail: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  stats.queued++;
  const run = tail.then(async () => {
    stats.queued--;
    stats.busy = true;
    try {
      return await fn();
    } finally {
      stats.busy = false;
      stats.currentJob = null;
    }
  });
  tail = run.catch(() => undefined);
  return run;
}

async function prove(input: CircuitInput) {
  const wtns: { type: 'mem'; data?: Uint8Array } = { type: 'mem' };
  const t0 = performance.now();
  await snarkjs.wtns.calculate(input, { type: 'mem', data: wasm }, wtns);
  const t1 = performance.now();
  const { proof, publicSignals } = await snarkjs.groth16.prove({ type: 'mem', data: zkey }, wtns);
  const t2 = performance.now();
  return { proof, publicSignals, witnessMs: Math.round(t1 - t0), provingMs: Math.round(t2 - t1) };
}

const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

app.post<{ Body: { input: CircuitInput; jobId?: string } }>('/prove', async (req, reply) => {
  const { input, jobId } = req.body ?? ({} as never);
  if (!input || typeof input !== 'object') return reply.code(400).send({ error: 'missing circuit input' });
  try {
    const result = await enqueue(async () => {
      stats.currentJob = jobId ?? null;
      return prove(input);
    });
    stats.completed++;
    stats.lastProvingMs = result.witnessMs + result.provingMs;
    stats.totalProvingMs += stats.lastProvingMs;
    return { ...result, node: NODE_ID };
  } catch (e) {
    stats.failed++;
    // Unsatisfiable witnesses (e.g. inconsistent inputs) surface here.
    return reply.code(422).send({ error: e instanceof Error ? e.message : String(e), node: NODE_ID });
  }
});

app.get('/health', async () => ({
  id: NODE_ID,
  host: hostname(),
  status: stats.busy ? 'busy' : 'idle',
  queued: stats.queued,
  completed: stats.completed,
  failed: stats.failed,
  lastMs: stats.lastProvingMs,
  avgMs: stats.completed ? Math.round(stats.totalProvingMs / stats.completed) : null,
  currentJob: stats.currentJob,
  uptimeS: Math.round((Date.now() - stats.startedAt) / 1000),
  circuit: { name: info.name, constraints: info.constraints, vkHash: info.vkHash, publicSignals: vk.nPublic },
}));

async function warmUp() {
  // An all-zero model/input is a satisfying witness: initialises the curve + WASM before real traffic.
  const zeros = (n: number) => new Array<number>(n).fill(0);
  const weights = {
    w1: zeros(CIRCUIT.hidden).map(() => zeros(CIRCUIT.inputs)),
    b1: zeros(CIRCUIT.hidden),
    w2: zeros(CIRCUIT.outputs).map(() => zeros(CIRCUIT.hidden)),
    b2: zeros(CIRCUIT.outputs),
  };
  const t0 = performance.now();
  const r = await prove(buildCircuitInput({ weights, salt: 0n, features: zeros(CIRCUIT.inputs), nonce: 0n, label: 0 }));
  const ok = await snarkjs.groth16.verify(vk, r.publicSignals, r.proof);
  console.log(`warm-up proof ${ok ? 'verified' : 'FAILED'} in ${Math.round(performance.now() - t0)} ms`);
}

await warmUp();
await app.listen({ port: PORT, host: HOST });
console.log(`${NODE_ID} proving ${info.name} (${info.constraints} constraints) on http://${HOST}:${PORT}`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
