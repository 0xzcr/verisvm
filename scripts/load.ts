/**
 * Concurrency / throughput probe against a running stack (npm run dev).
 *
 *   npm run load -- [--users 8] [--rounds 2]
 *
 * Each simulated user escrows on-chain, calls the provider, and waits for on-chain settlement.
 * Reports end-to-end latency percentiles, throughput and how jobs spread across prover nodes.
 */
import { createSolanaRpc, generateKeyPairSigner, lamports, type Address } from '@solana/kit';
import { createEscrowedRequest, getRequest, listModels } from '@zkinfer/client';
import type { JobView } from '@zkinfer/core';

const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8787';
const rpc = createSolanaRpc(process.env.RPC_URL ?? 'http://127.0.0.1:8899');
const arg = (name: string, def: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const USERS = arg('users', 8);
const ROUNDS = arg('rounds', 2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(GATEWAY + path, { ...init, headers: { 'content-type': 'application/json' } });
  const body = await res.json();
  if (!res.ok) throw new Error(`${path}: ${body.error ?? res.status}`);
  return body as T;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function main() {
  const config = await api<{ provider: { address: Address } }>('/v1/config');
  await api('/admin/behavior', { method: 'POST', body: JSON.stringify({ behavior: 'honest' }) });
  for (const id of ['digits-pro', 'digits-lite']) await api(`/admin/models/${id}/register`, { method: 'POST', body: '{}' });
  const model = (await listModels(rpc)).find((m) => m.modelId === 'digits-pro' && m.provider === config.provider.address);
  if (!model) throw new Error('digits-pro not registered');
  const samples = (await api<{ samples: { features: number[] }[] }>('/v1/samples')).samples;

  const users = await Promise.all(Array.from({ length: USERS }, () => generateKeyPairSigner()));
  await Promise.all(users.map((u) => rpc.requestAirdrop(u.address, lamports(2_000_000_000n)).send()));
  for (const u of users) while ((await rpc.getBalance(u.address).send()).value === 0n) await sleep(300);
  console.log(`${USERS} users funded; ${ROUNDS} round(s) of ${USERS} concurrent verified inferences\n`);

  const latencies: number[] = [];
  const proving: number[] = [];
  const byNode = new Map<string, number>();
  let verified = 0;
  const t0 = performance.now();

  for (let round = 0; round < ROUNDS; round++) {
    await Promise.all(
      users.map(async (user, i) => {
        const start = performance.now();
        const features = samples[(round * USERS + i) % samples.length].features;
        const esc = await createEscrowedRequest({ rpc, user, model: model.address, features });
        let job = await api<JobView>('/v1/inference', {
          method: 'POST',
          body: JSON.stringify({ request: esc.request, model: model.modelId, features, nonce: esc.nonce }),
        });
        while (!['verified', 'rejected', 'failed'].includes(job.stage)) {
          await sleep(200);
          job = await api<JobView>(`/v1/jobs/${job.id}`);
        }
        const onChain = await getRequest(rpc, esc.request);
        if (onChain?.status === 'Verified') verified++;
        latencies.push(performance.now() - start);
        proving.push((job.timings.witnessMs ?? 0) + (job.timings.provingMs ?? 0));
        byNode.set(job.prover ?? '?', (byNode.get(job.prover ?? '?') ?? 0) + 1);
      }),
    );
    console.log(`round ${round + 1}: done`);
  }

  const wall = (performance.now() - t0) / 1000;
  const total = USERS * ROUNDS;
  console.log(`
requests           ${total} (${verified} verified on-chain)
wall time          ${wall.toFixed(1)} s
throughput         ${(total / wall).toFixed(2)} verified inferences/s  (${((total / wall) * 60).toFixed(0)}/min)
end-to-end p50/p95 ${(pct(latencies, 50) / 1000).toFixed(2)} s / ${(pct(latencies, 95) / 1000).toFixed(2)} s   (escrow tx + inference + proof + settlement tx)
proving p50        ${pct(proving, 50)} ms per proof
prover spread      ${[...byNode.entries()].map(([n, c]) => `${n}: ${c}`).join(', ')}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
