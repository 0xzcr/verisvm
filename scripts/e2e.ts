/**
 * End-to-end acceptance test: plays the USER against the real stack.
 *
 *   npm run e2e                  # against a running stack (npm run dev)
 *   npm run e2e -- --with-stack  # boots validator + provers + gateway headless, tests, tears down
 *
 * For each provider behaviour it: escrows a request on Solana, calls the provider API,
 * waits for settlement, then checks (a) the on-chain verdict and (b) the client-side
 * verification report computed WITHOUT trusting the provider.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createSolanaRpc, generateKeyPairSigner, lamports, type Address } from '@solana/kit';
import * as snarkjs from 'snarkjs';
import {
  createEscrowedRequest,
  getCircuit,
  getRequest,
  listModels,
  verifyInference,
  type CheckId,
} from '@zkinfer/client';
import type { JobView, ProviderBehavior, RejectReasonName, RequestStatusName, SnarkjsProof } from '@zkinfer/core';

const root = resolve(import.meta.dirname, '..');
const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8787';
const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8899';
const rpc = createSolanaRpc(RPC_URL);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Scenario {
  behavior: ProviderBehavior;
  status: RequestStatusName;
  reason: RejectReasonName;
  local: Partial<Record<CheckId, boolean>>;
}

const SCENARIOS: Scenario[] = [
  { behavior: 'honest', status: 'Verified', reason: 'None', local: { proof: true, model: true, input: true, output: true, chain: true } },
  { behavior: 'substitute', status: 'Rejected', reason: 'ModelCommitmentMismatch', local: { proof: true, model: false, input: true, output: true, chain: false } },
  { behavior: 'forge', status: 'Rejected', reason: 'InvalidProof', local: { proof: false, model: true, input: true, chain: false } },
  { behavior: 'tamper', status: 'Rejected', reason: 'InvalidProof', local: { proof: false, model: true, input: true, output: false, chain: false } },
  { behavior: 'replay', status: 'Rejected', reason: 'InputCommitmentMismatch', local: { proof: true, model: true, input: false, chain: false } },
];

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(GATEWAY + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${body.error ?? ''}`);
  return body as T;
}

async function startStack(): Promise<ChildProcess> {
  mkdirSync(join(root, '.localnet'), { recursive: true });
  const log = createWriteStream(join(root, '.localnet', 'e2e-stack.log'));
  console.log('booting headless stack (logs: .localnet/e2e-stack.log)…');
  const child = spawn('node', [join(root, 'scripts', 'dev.mjs'), '--no-web', '--register'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('stack exited during startup; see .localnet/e2e-stack.log');
    try {
      const s = await api<{ provers: { status: string }[] }>('/admin/state');
      if (s.provers.every((p) => p.status !== 'down')) return child;
    } catch {
      /* not yet */
    }
    await sleep(1000);
  }
  throw new Error('stack did not start in time');
}

async function waitForJob(id: string): Promise<JobView> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const job = await api<JobView>(`/v1/jobs/${id}`);
    if (['verified', 'rejected', 'failed'].includes(job.stage)) return job;
    await sleep(300);
  }
  throw new Error(`job ${id} did not finish`);
}

async function main() {
  const stack = process.argv.includes('--with-stack') ? await startStack() : null;
  const results: string[][] = [];
  let failures = 0;
  try {
    const config = await api<{ provider: { address: Address } }>('/v1/config');
    for (const id of ['digits-pro', 'digits-lite']) await api(`/admin/models/${id}/register`, { method: 'POST', body: '{}' });

    const registry = (await listModels(rpc)).filter((m) => m.provider === config.provider.address);
    const paid = registry.find((m) => m.modelId === 'digits-pro');
    if (!paid) throw new Error('digits-pro is not registered on-chain');
    const circuit = await getCircuit(rpc, paid.circuit);
    if (!circuit) throw new Error('circuit account missing');
    const samples = (await api<{ samples: { label: number; features: number[] }[] }>('/v1/samples')).samples;

    const user = await generateKeyPairSigner();
    await rpc.requestAirdrop(user.address, lamports(2_000_000_000n)).send();
    for (let i = 0; i < 40; i++) {
      if ((await rpc.getBalance(user.address).send()).value > 0n) break;
      await sleep(500);
    }
    console.log(`user ${user.address} funded; paying for ${paid.name} (${Number(paid.priceLamports) / 1e9} SOL/inference)\n`);

    for (const [i, sc] of SCENARIOS.entries()) {
      await api('/admin/behavior', { method: 'POST', body: JSON.stringify({ behavior: sc.behavior }) });
      const sample = samples[(i * 7) % samples.length];
      const esc = await createEscrowedRequest({ rpc, user, model: paid.address, features: sample.features });
      const accepted = await api<JobView>('/v1/inference', {
        method: 'POST',
        body: JSON.stringify({ request: esc.request, model: 'digits-pro', features: sample.features, nonce: esc.nonce }),
      });
      const job = await waitForJob(accepted.id);
      const onChain = await getRequest(rpc, esc.request);

      const problems: string[] = [];
      if (job.stage === 'failed') problems.push(`job failed: ${job.error}`);
      if (onChain?.status !== sc.status) problems.push(`on-chain status ${onChain?.status} != ${sc.status}`);
      if (onChain?.rejectReason !== sc.reason) problems.push(`reason ${onChain?.rejectReason} != ${sc.reason}`);
      if (sc.status === 'Rejected' && onChain && onChain.slashedLamports !== 2n * paid.priceLamports) {
        problems.push(`slashed ${onChain.slashedLamports} != 2x price`);
      }

      if (job.proof && job.publicSignals && job.output) {
        const report = await verifyInference({
          proof: job.proof as SnarkjsProof,
          publicSignals: job.publicSignals,
          features: sample.features,
          nonce: esc.nonce,
          output: job.output,
          paidModel: paid,
          registry,
          verifyingKey: circuit.verifyingKey,
          request: onChain,
          groth16Verify: (vk, signals, proof) => snarkjs.groth16.verify(vk, signals, proof),
        });
        for (const [id, expected] of Object.entries(sc.local)) {
          const got = report.checks.find((c) => c.id === id)?.ok;
          if (got !== expected) problems.push(`local check "${id}" = ${got}, expected ${expected}`);
        }
        if (sc.behavior === 'substitute' && report.provenModel?.modelId !== 'digits-lite') {
          problems.push('client could not identify the substituted model');
        }
      } else {
        problems.push('job returned no proof');
      }

      const ok = problems.length === 0;
      if (!ok) failures++;
      results.push([
        sc.behavior,
        onChain?.status ?? '?',
        onChain?.rejectReason ?? '?',
        job.computeUnits ? job.computeUnits.toLocaleString('en-US') : '—',
        job.timings.provingMs != null ? `${(job.timings.witnessMs ?? 0) + job.timings.provingMs} ms` : 'cached',
        `${job.timings.totalMs ?? '?'} ms`,
        ok ? '\x1b[32mPASS\x1b[0m' : `\x1b[31mFAIL\x1b[0m ${problems.join('; ')}`,
      ]);
      console.log(`${ok ? '\x1b[32m✔' : '\x1b[31m✘'}\x1b[0m ${sc.behavior.padEnd(10)} -> ${onChain?.status} (${onChain?.rejectReason})`);
    }
    await api('/admin/behavior', { method: 'POST', body: JSON.stringify({ behavior: 'honest' }) });
  } finally {
    if (stack) {
      stack.kill('SIGTERM');
      await sleep(2500);
    }
  }

  const head = ['behaviour', 'on-chain', 'reason', 'verify CU', 'proving', 'end-to-end', 'result'];
  const widths = head.map((h, i) => Math.max(h.length, ...results.map((r) => r[i].replace(/\x1b\[\d+m/g, '').length)));
  const line = (r: string[]) => r.map((c, i) => c + ' '.repeat(widths[i] - c.replace(/\x1b\[\d+m/g, '').length)).join('  ');
  console.log('\n' + line(head) + '\n' + widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of results) console.log(line(r));
  console.log(failures ? `\n\x1b[31m${failures} scenario(s) failed\x1b[0m` : '\n\x1b[32mall scenarios passed\x1b[0m');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
