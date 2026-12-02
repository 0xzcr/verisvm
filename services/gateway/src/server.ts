import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { BEHAVIORS, CIRCUIT, toHex, type InferenceRequestBody, type ProviderBehavior } from '@zkinfer/core';
import { ZKINFER_PROGRAM_ADDRESS } from '@zkinfer/client';
import type { ProviderChain } from './chain.js';
import type { Config } from './config.js';
import type { EventHub } from './events.js';
import { HttpError, type JobManager } from './jobs.js';
import { publicModel, type LoadedModel } from './models.js';
import type { ProverPool } from './prover-pool.js';

interface Deps {
  config: Config;
  chain: ProviderChain;
  pool: ProverPool;
  jobs: JobManager;
  events: EventHub;
  models: Map<string, LoadedModel>;
}

/** JSON with bigints rendered as decimal strings. */
const stringify = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

export function buildServer(deps: Deps): FastifyInstance {
  const { config, chain, pool, jobs, events, models } = deps;
  const circuitInfo = JSON.parse(readFileSync(join(config.circuitDir, 'circuit.json'), 'utf8'));
  const samples = JSON.parse(readFileSync(config.samplesPath, 'utf8'));

  const app = Fastify({ logger: false });
  app.setReplySerializer((payload) => stringify(payload));
  app.register(cors, { origin: true });

  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof HttpError ? err.statusCode : (err as { statusCode?: number }).statusCode ?? 500;
    reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
  });

  const requireAdmin = (req: FastifyRequest) => {
    if (config.adminToken && req.headers.authorization !== `Bearer ${config.adminToken}`) {
      throw new HttpError(401, 'admin token required');
    }
  };

  // ------------------------------------------------------------------ public API
  app.get('/health', async () => ({ ok: true, service: 'zkinfer-gateway' }));

  app.get('/v1/config', async () => ({
    programId: ZKINFER_PROGRAM_ADDRESS,
    rpcUrl: config.publicRpcUrl,
    provider: { authority: chain.authority, address: chain.providerPda, name: config.providerName },
    circuit: { address: chain.circuitPda, vkHash: toHex(chain.vkHash) },
  }));

  /** Model catalog: public cards (no weights) + where to find each on-chain. */
  app.get('/v1/models', async () => {
    const out = [];
    for (const m of models.values()) {
      out.push({ ...publicModel(m), address: await chain.modelPda(m), onChain: await chain.getModel(m) });
    }
    return { models: out };
  });

  app.get('/v1/circuit', async () => ({ ...circuitInfo, address: chain.circuitPda, circuit: CIRCUIT }));

  app.get('/v1/samples', async () => samples);

  /** Submit an inference for an escrowed request. Returns immediately; poll the job or stream events. */
  app.post<{ Body: InferenceRequestBody }>('/v1/inference', async (req, reply) => {
    const job = jobs.submit(req.body);
    return reply.code(202).send(job);
  });

  app.get<{ Params: { id: string } }>('/v1/jobs/:id', async (req) => {
    const job = jobs.get(req.params.id);
    if (!job) throw new HttpError(404, 'job not found');
    return job;
  });

  app.get('/v1/jobs', async () => ({ jobs: jobs.list(50), stats: jobs.stats() }));

  /** Live event stream (Server-Sent Events). */
  app.get('/v1/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
      'x-accel-buffering': 'no',
    });
    for (const e of events.recent(150)) res.write(`data: ${stringify(e)}\n\n`);
    const unsubscribe = events.subscribe((e) => res.write(`data: ${stringify(e)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      unsubscribe();
      clearInterval(ping);
    });
  });

  // ------------------------------------------------------------- provider console
  app.get('/admin/state', async () => {
    const onChain = await chain.getProvider();
    return {
      behavior: jobs.behavior,
      behaviors: Object.values(BEHAVIORS),
      provider: {
        name: config.providerName,
        authority: chain.authority,
        address: chain.providerPda,
        walletLamports: await chain.balance(),
        onChain,
      },
      provers: pool.snapshot(),
      jobs: jobs.list(30),
      stats: jobs.stats(),
    };
  });

  app.post<{ Body: { behavior: ProviderBehavior } }>('/admin/behavior', async (req) => {
    requireAdmin(req);
    jobs.setBehavior(req.body?.behavior);
    return { behavior: jobs.behavior };
  });

  app.post<{ Params: { id: string } }>('/admin/models/:id/register', async (req) => {
    requireAdmin(req);
    const m = models.get(req.params.id);
    if (!m) throw new HttpError(404, 'unknown model');
    const res = await chain.registerModel(m);
    return { ...res, model: await chain.getModel(m) };
  });

  app.post<{ Params: { id: string }; Body: { active: boolean } }>('/admin/models/:id/active', async (req) => {
    requireAdmin(req);
    const m = models.get(req.params.id);
    if (!m) throw new HttpError(404, 'unknown model');
    const signature = await chain.setModelActive(m, !!req.body?.active);
    events.emit('chain.model_status', 'info', `${m.file.name} ${req.body?.active ? 'resumed' : 'paused'} for new requests`);
    return { signature, model: await chain.getModel(m) };
  });

  return app;
}
