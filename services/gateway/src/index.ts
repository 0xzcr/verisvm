/**
 * zkInfer provider gateway.
 *
 * The integration point for an AI provider: it fronts the inference stack, turns every
 * paid request into a zero-knowledge proof (via the prover pool) and settles it on Solana.
 */
import { ProviderChain } from './chain.js';
import { config } from './config.js';
import { EventHub } from './events.js';
import { JobManager } from './jobs.js';
import { loadModels } from './models.js';
import { ProverPool } from './prover-pool.js';
import { buildServer } from './server.js';

const events = new EventHub();
const models = loadModels(config);
const chain = await ProviderChain.connect(config, events);

await chain.waitForRpc();
await chain.ensureFunds();
await chain.ensureProvider();
await chain.ensureCircuit();
if (config.autoRegisterModels) {
  for (const m of models.values()) await chain.registerModel(m);
}

const pool = new ProverPool(config.proverUrls, events);
const jobs = new JobManager({ chain, pool, models, events, config });
const app = buildServer({ config, chain, pool, jobs, events, models });

await app.listen({ port: config.port, host: config.host });
events.emit(
  'gateway.ready',
  'success',
  `Gateway ready on http://${config.host}:${config.port} — provider ${chain.authority}, ${models.size} models, ${config.proverUrls.length} prover nodes`,
);

const shutdown = async () => {
  pool.close();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
