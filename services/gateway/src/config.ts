import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..', '..');
const env = process.env;
const list = (v: string | undefined, fallback: string) =>
  (v ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export const config = {
  root,
  port: Number(env.PORT ?? 8787),
  host: env.HOST ?? '127.0.0.1',
  /** RPC the gateway talks to. */
  rpcUrl: env.RPC_URL ?? 'http://127.0.0.1:8899',
  /** RPC URL shown to humans (explorer links). */
  publicRpcUrl: env.PUBLIC_RPC_URL ?? 'http://localhost:8899',
  proverUrls: list(env.PROVER_URLS, 'http://127.0.0.1:8801,http://127.0.0.1:8802'),
  keypairPath: env.PROVIDER_KEYPAIR ?? join(root, '.localnet', 'provider.json'),
  modelsDir: env.MODELS_DIR ?? join(root, 'artifacts', 'models'),
  circuitDir: env.CIRCUIT_DIR ?? join(root, 'artifacts', 'circuit'),
  samplesPath: env.SAMPLES_PATH ?? join(root, 'artifacts', 'samples.json'),

  providerName: env.PROVIDER_NAME ?? 'Acme Inference Co.',
  providerEndpoint: env.PROVIDER_ENDPOINT ?? 'http://localhost:8787',
  bondLamports: BigInt(env.PROVIDER_BOND_LAMPORTS ?? 2_000_000_000),
  /** Register every local model on startup (otherwise the provider console does it live). */
  autoRegisterModels: env.AUTO_REGISTER_MODELS === 'true',
  /** Optional bearer token for /admin routes (unset = open, fine for localhost demos). */
  adminToken: env.ADMIN_TOKEN || null,

  /** Price list (lamports per inference). */
  prices: {
    'digits-pro': BigInt(env.PRICE_DIGITS_PRO ?? 20_000_000), // 0.02 SOL
    'digits-lite': BigInt(env.PRICE_DIGITS_LITE ?? 5_000_000), // 0.005 SOL
  } as Record<string, bigint>,
  defaultPriceLamports: 10_000_000n,
  /** The cheap model a dishonest provider swaps in. */
  substituteModelId: env.SUBSTITUTE_MODEL ?? 'digits-lite',

  submitComputeUnits: Number(env.SUBMIT_COMPUTE_UNITS ?? 300_000),
  /** Localnet only: top the provider wallet up when it drops below this. */
  minProviderSol: 5,
} as const;

export type Config = typeof config;
