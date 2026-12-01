#!/usr/bin/env node
/**
 * Run the whole zkInfer stack locally with one command:
 *
 *   solana-test-validator (zkInfer program preloaded at genesis)
 *   N stateless prover nodes          :8801, :8802, ...
 *   provider gateway                  :8787
 *   web app (user + provider + chain) :5173
 *
 * Flags:
 *   --register      register Model X and Model Y at startup (otherwise do it live in the UI)
 *   --keep-ledger   keep the previous ledger instead of starting from genesis
 *   --no-web        backend only (used by `npm run e2e -- --with-stack`)
 *   --no-open       don't open the browser
 * Env: PROVER_REPLICAS (default 2), RPC_PORT (8899), GATEWAY_PORT (8787), WEB_PORT (5173)
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const args = new Set(process.argv.slice(2));
const PROVERS = Number(process.env.PROVER_REPLICAS ?? 2);
const RPC_PORT = Number(process.env.RPC_PORT ?? 8899);
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT ?? 8787);
const WEB_PORT = Number(process.env.WEB_PORT ?? 5173);
const RPC = `http://127.0.0.1:${RPC_PORT}`;
const PROGRAM_ID = /zkinfer\s*=\s*"(\w+)"/.exec(readFileSync(join(root, 'Anchor.toml'), 'utf8'))[1];
const bin = (name) => join(root, 'node_modules', '.bin', name);

const C = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', magenta: '\x1b[35m', blue: '\x1b[34m' };
const say = (msg) => console.log(`${C.bold}${C.magenta}[zkinfer]${C.reset} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------ preflight
const required = [
  ['target/deploy/zkinfer.so', 'npm run program:build'],
  ['artifacts/circuit/zkinfer_mlp_final.zkey', 'npm run circuits'],
  ['artifacts/circuit/zkinfer_mlp.wasm', 'npm run circuits'],
  ['artifacts/models/digits-pro.json', 'npm run train'],
  ['packages/client/src/generated/index.ts', 'npm run codegen'],
];
const missing = required.filter(([f]) => !existsSync(join(root, f)));
if (missing.length) {
  console.error(`${C.red}Missing build artifacts:${C.reset}`);
  for (const [f, fix] of missing) console.error(`  ${f}   ->  ${fix}`);
  console.error(`Run ${C.bold}npm run setup${C.reset} once to build everything.`);
  process.exit(1);
}

async function rpc(method, params = []) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(1500),
  });
  return (await res.json()).result;
}

async function portBusy(port) {
  try {
    await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) });
    return true;
  } catch (e) {
    return e?.cause?.code !== 'ECONNREFUSED';
  }
}

// ------------------------------------------------------------------------ processes
const children = [];
let shuttingDown = false;

function run(name, color, cmd, cmdArgs, opts = {}) {
  const child = spawn(cmd, cmdArgs, {
    cwd: opts.cwd ?? root,
    env: { ...process.env, FORCE_COLOR: '1', ...opts.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });
  const tag = `${color}[${name}]${C.reset}`;
  const pipe = (stream) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) if (line.trim() && !opts.silent) console.log(`${tag} ${line}`);
      if (opts.logFile) opts.logFile.write(d);
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);
  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`${C.red}[zkinfer] ${name} exited unexpectedly (code ${code}, signal ${signal})${C.reset}`);
      if (opts.logFile) console.error(`${C.red}          see ${opts.logPath}${C.reset}`);
      shutdown(1);
    }
  });
  children.push({ name, child });
  return child;
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  say('shutting down…');
  for (const { child } of children) child.kill('SIGTERM');
  await sleep(1500);
  for (const { child } of children) if (child.exitCode === null) child.kill('SIGKILL');
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function waitFor(label, check, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error(`${label} did not become ready within ${timeoutMs / 1000}s`);
}

// ------------------------------------------------------------------------ main
async function main() {
  mkdirSync(join(root, '.localnet'), { recursive: true });

  // 1. Solana
  const existing = await rpc('getAccountInfo', [PROGRAM_ID, { encoding: 'base64' }]).catch(() => undefined);
  if (existing?.value?.executable) {
    say(`reusing the validator already running on :${RPC_PORT} (zkInfer program found)`);
  } else if (await portBusy(RPC_PORT)) {
    throw new Error(`port ${RPC_PORT} is in use by something that isn't a zkInfer validator; stop it or set RPC_PORT`);
  } else {
    const logPath = join(root, '.localnet', 'validator.log');
    const vArgs = [
      '--quiet',
      '--ledger', join(root, '.localnet', 'ledger'),
      '--rpc-port', String(RPC_PORT),
      '--bpf-program', PROGRAM_ID, join(root, 'target', 'deploy', 'zkinfer.so'),
      '--limit-ledger-size', '50000000',
    ];
    if (!args.has('--keep-ledger')) vArgs.unshift('--reset');
    say(`starting solana-test-validator (program ${PROGRAM_ID}) — logs: .localnet/validator.log`);
    run('validator', C.green, 'solana-test-validator', vArgs, { silent: true, logFile: createWriteStream(logPath), logPath });
    await waitFor('solana-test-validator', async () => (await rpc('getHealth')) === 'ok');
    say(`${C.green}Solana localnet ready on ${RPC}${C.reset}`);
  }

  // 2. Prover nodes
  const proverUrls = [];
  for (let i = 0; i < PROVERS; i++) {
    const port = 8801 + i;
    proverUrls.push(`http://127.0.0.1:${port}`);
    run(`prover-${i + 1}`, C.cyan, bin('tsx'), [join(root, 'services/prover/src/index.ts')], {
      env: { PORT: String(port), PROVER_ID: `prover-${i + 1}` },
    });
  }

  // 3. Gateway
  run('gateway', C.yellow, bin('tsx'), [join(root, 'services/gateway/src/index.ts')], {
    env: {
      PORT: String(GATEWAY_PORT),
      RPC_URL: RPC,
      PUBLIC_RPC_URL: `http://localhost:${RPC_PORT}`,
      PROVER_URLS: proverUrls.join(','),
      AUTO_REGISTER_MODELS: args.has('--register') ? 'true' : process.env.AUTO_REGISTER_MODELS ?? 'false',
    },
  });
  await waitFor('gateway', async () => (await fetch(`http://127.0.0.1:${GATEWAY_PORT}/health`)).ok, 180_000);
  await waitFor('provers', async () => {
    const res = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/admin/state`);
    const s = await res.json();
    return s.provers.every((p) => p.status !== 'down');
  });

  // 4. Web
  if (!args.has('--no-web')) {
    const webArgs = ['--port', String(WEB_PORT), '--strictPort'];
    if (!args.has('--no-open') && !process.env.CI) webArgs.push('--open');
    run('web', C.blue, bin('vite'), webArgs, {
      cwd: join(root, 'apps', 'web'),
      env: { ZKINFER_GATEWAY: `http://127.0.0.1:${GATEWAY_PORT}`, ZKINFER_RPC: RPC },
    });
    await waitFor('web', async () => (await fetch(`http://127.0.0.1:${WEB_PORT}`)).ok);
  }

  console.log(`
${C.bold}${C.green}  zkInfer is running${C.reset}
  ${C.bold}Demo app${C.reset}        ${args.has('--no-web') ? C.dim + '(disabled)' + C.reset : `http://localhost:${WEB_PORT}`}
  ${C.bold}Gateway API${C.reset}     http://localhost:${GATEWAY_PORT}   (events: /v1/events)
  ${C.bold}Solana RPC${C.reset}      http://localhost:${RPC_PORT}
  ${C.bold}Program${C.reset}         ${PROGRAM_ID}
  ${C.bold}Explorer${C.reset}        https://explorer.solana.com/address/${PROGRAM_ID}?cluster=custom&customUrl=http%3A%2F%2Flocalhost%3A${RPC_PORT}
  ${C.dim}Ctrl+C to stop everything${C.reset}
`);
}

main().catch((e) => {
  console.error(`${C.red}[zkinfer] ${e.message}${C.reset}`);
  shutdown(1);
});
