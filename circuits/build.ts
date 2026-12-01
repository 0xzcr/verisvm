/**
 * Circuit build pipeline:
 *
 *   1. compile    circom -> R1CS + witness generator (WASM)
 *   2. phase 1    download the Hermez/iden3 Powers of Tau (54 contributions + beacon), verify blake2b
 *   3. phase 2    Groth16 circuit-specific setup: fresh contribution + public random beacon
 *   4. export     verifying key, Solana-encoded VK hash, proving artifacts -> artifacts/circuit/
 *   5. smoke test prove + verify one inference, write a fixture for the Rust program tests
 *
 * Usage: npm run circuits [-- --force]
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as snarkjs from 'snarkjs';
import {
  CIRCUIT,
  buildCircuitInput,
  encodeProof,
  encodePublicSignals,
  encodeVerifyingKey,
  forward,
  randomFieldElement,
  toHex,
  verifyingKeyHash,
  type ModelFile,
  type SnarkjsVerifyingKey,
} from '@zkinfer/core';

const root = resolve(import.meta.dirname, '..');
const srcDir = join(root, 'circuits', 'src');
const buildDir = join(root, 'circuits', 'build');
const ptauDir = join(root, 'circuits', 'ptau');
const outDir = join(root, 'artifacts', 'circuit');
const force = process.argv.includes('--force');

// Hermez/iden3 phase-1 ceremony files (54 contributions + beacon). Checksums from the snarkjs README.
const PTAU_SOURCE = 'https://circom.info';
const PTAU_BLAKE2B: Record<number, string> = {
  14: 'eeefbcf7c3803b523c94112023c7ff89558f9b8e0cf5d6cdcba3ade60f168af4a181c9c21774b94fbae6c90411995f7d854d02ebd93fb66043dbb06f17a831c1',
  15: '982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e',
  16: '6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125',
  17: '6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345',
  18: '7e6a9c2e5f05179ddfc923f38f917c9e6831d16922a902b0b4758b8e79c2ab8a81bb5f29952e16ee6c5067ed044d7857b5de120a90704c1d3b637fd94b95b13e',
  19: 'bca9d8b04242f175189872c42ceaa21e2951e0f0f272a0cc54fc37193ff6648600eaf1c555c70cdedfaf9fb74927de7aa1d33dc1e2a7f1a50619484989da0887',
  20: '89a66eb5590a1c94e3f1ee0e72acf49b1669e050bb5f93c73b066b564dca4e0c7556a52b323178269d64af325d8fdddb33da3a27c34409b821de82aa2bf1a27b',
};

function ptauFor(power: number) {
  const p = Math.max(14, power);
  const blake2b = PTAU_BLAKE2B[p];
  if (!blake2b) throw new Error(`circuit needs a 2^${p} ceremony; add its checksum to PTAU_BLAKE2B`);
  const file = `powersOfTau28_hez_final_${String(p).padStart(2, '0')}.ptau`;
  return { power: p, file, url: `${PTAU_SOURCE}/${file}`, blake2b, path: join(ptauDir, file) };
}
type Ptau = ReturnType<typeof ptauFor>;

const r1csPath = join(buildDir, 'main.r1cs');
const wasmPath = join(buildDir, 'main_js', 'main.wasm');
const zkeyFinal = join(buildDir, 'main_final.zkey');

const log = (msg: string) => console.log(`\x1b[36m[circuits]\x1b[0m ${msg}`);
const quiet = { info() {}, debug() {}, warn: console.warn, error: console.error };
const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : 0);
const mb = (p: string) => (statSync(p).size / 1024 / 1024).toFixed(1) + ' MB';

function findCircom(): string {
  const candidates = [process.env.CIRCOM, join(root, '.tools', 'bin', 'circom'), 'circom'].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      execFileSync(c, ['--version'], { stdio: 'ignore' });
      return c;
    } catch {
      /* try next */
    }
  }
  throw new Error('circom not found. Run `npm run setup` (builds circom 2.2.3 into .tools/bin) or install circom >= 2.1.9.');
}

async function compile() {
  const sources = ['main.circom', 'zkinfer_mlp.circom'].map((f) => mtime(join(srcDir, f)));
  if (!force && existsSync(r1csPath) && existsSync(wasmPath) && mtime(r1csPath) > Math.max(...sources)) {
    log('compile: up to date');
    return;
  }
  const circom = findCircom();
  log(`compile: ${execFileSync(circom, ['--version']).toString().trim()}`);
  mkdirSync(buildDir, { recursive: true });
  execFileSync(circom, [join(srcDir, 'main.circom'), '--r1cs', '--wasm', '--sym', '--O2', '-o', buildDir], {
    stdio: 'inherit',
  });
}

/** Smallest ceremony that fits: snarkjs needs 2^power >= constraints + public signals + 1. */
async function requiredPower(): Promise<number> {
  const r1cs = await snarkjs.r1cs.info(r1csPath);
  return Math.ceil(Math.log2(r1cs.nConstraints + r1cs.nPubInputs + r1cs.nOutputs + 1));
}

async function downloadPtau(): Promise<Ptau> {
  const PTAU = ptauFor(await requiredPower());
  const ptauPath = PTAU.path;
  mkdirSync(ptauDir, { recursive: true });
  if (!existsSync(ptauPath)) {
    log(`phase 1: downloading ${PTAU.url} (2^${PTAU.power} powers, ~${(2 ** PTAU.power * 1152 / 1024 / 1024).toFixed(0)} MB)`);
    const res = await fetch(PTAU.url);
    if (!res.ok || !res.body) throw new Error(`ptau download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    let seen = 0;
    let lastPct = -1;
    const tmp = ptauPath + '.part';
    const progress = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        seen += chunk.length;
        const pct = total ? Math.floor((seen / total) * 100) : 0;
        if (pct !== lastPct && pct % 10 === 0) {
          lastPct = pct;
          process.stdout.write(`\r\x1b[36m[circuits]\x1b[0m phase 1: ${pct}%   `);
        }
        ctl.enqueue(chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(progress) as never), createWriteStream(tmp));
    process.stdout.write('\n');
    renameSync(tmp, ptauPath);
  }
  log('phase 1: verifying blake2b-512 checksum');
  const hash = createHash('blake2b512').update(readFileSync(ptauPath)).digest('hex');
  if (hash !== PTAU.blake2b) throw new Error(`ptau checksum mismatch: ${hash}`);
  log(`phase 1: checksum OK — ${PTAU.file} (Hermez ceremony, 54 contributions + beacon)`);
  return PTAU;
}

async function setup(PTAU: Ptau): Promise<{ contributionHash: string; beacon: string }> {
  const transcriptPath = join(buildDir, 'setup-transcript.json');
  if (!force && existsSync(zkeyFinal) && mtime(zkeyFinal) > mtime(r1csPath) && existsSync(transcriptPath)) {
    log('phase 2: up to date');
    return JSON.parse(readFileSync(transcriptPath, 'utf8'));
  }
  const zkey0 = join(buildDir, 'main_0000.zkey');
  const zkey1 = join(buildDir, 'main_0001.zkey');
  log('phase 2: generating circuit-specific proving key (this takes a minute)');
  await snarkjs.zKey.newZKey(r1csPath, PTAU.path, zkey0, quiet);
  log('phase 2: contributing fresh randomness');
  const contributionHash = await snarkjs.zKey.contribute(zkey0, zkey1, 'zkInfer setup contribution', toHex(randomBytes(64)), quiet);
  const beacon = toHex(randomBytes(32));
  log('phase 2: applying random beacon');
  await snarkjs.zKey.beacon(zkey1, zkeyFinal, 'zkInfer final beacon', beacon, 10, quiet);
  const transcript = {
    contributionHash: Buffer.from(contributionHash as Uint8Array).toString('hex'),
    beacon,
  };
  writeFileSync(transcriptPath, JSON.stringify(transcript, null, 2));
  return transcript;
}

async function exportArtifacts(PTAU: Ptau, transcript: { contributionHash: string; beacon: string }) {
  mkdirSync(outDir, { recursive: true });
  const vk = (await snarkjs.zKey.exportVerificationKey(zkeyFinal, quiet)) as SnarkjsVerifyingKey;
  if (vk.nPublic !== CIRCUIT.numPublicSignals) throw new Error(`expected ${CIRCUIT.numPublicSignals} public signals, got ${vk.nPublic}`);
  const encoded = encodeVerifyingKey(vk);
  const vkHash = toHex(verifyingKeyHash(encoded));
  const r1cs = await snarkjs.r1cs.info(r1csPath);

  copyFileSync(wasmPath, join(outDir, 'zkinfer_mlp.wasm'));
  copyFileSync(zkeyFinal, join(outDir, 'zkinfer_mlp_final.zkey'));
  writeFileSync(join(outDir, 'verification_key.json'), JSON.stringify(vk, null, 1));

  const info = {
    name: CIRCUIT.name,
    architecture: `${CIRCUIT.inputs}x${CIRCUIT.hidden}x${CIRCUIT.outputs} MLP (ReLU), int8 weights`,
    proofSystem: 'groth16',
    curve: 'bn254',
    constraints: r1cs.nConstraints,
    wires: r1cs.nVars,
    privateInputs: r1cs.nPrvInputs,
    publicSignals: vk.nPublic,
    publicSignalLayout: ['modelCommitment', 'inputCommitment', 'outputCommitment', 'predictedLabel'],
    vkHash,
    ptau: { file: PTAU.file, power: PTAU.power, source: PTAU.url, blake2b: PTAU.blake2b },
    phase2: transcript,
    files: {
      wasm: { path: 'zkinfer_mlp.wasm', size: statSync(join(outDir, 'zkinfer_mlp.wasm')).size },
      zkey: { path: 'zkinfer_mlp_final.zkey', size: statSync(join(outDir, 'zkinfer_mlp_final.zkey')).size },
    },
    builtAt: new Date().toISOString(),
  };
  writeFileSync(join(outDir, 'circuit.json'), JSON.stringify(info, null, 2));
  log(`export: ${r1cs.nConstraints} constraints, ${vk.nPublic} public signals, vk sha256 ${vkHash.slice(0, 16)}…`);
  log(`export: proving key ${mb(join(outDir, 'zkinfer_mlp_final.zkey'))}, witness wasm ${mb(join(outDir, 'zkinfer_mlp.wasm'))}`);
  return { vk, encoded, vkHash };
}

async function smokeTest(vk: SnarkjsVerifyingKey) {
  const model = JSON.parse(readFileSync(join(root, 'artifacts', 'models', 'digits-pro.json'), 'utf8')) as ModelFile;
  const sample = JSON.parse(readFileSync(join(root, 'artifacts', 'samples.json'), 'utf8')).samples[0];
  const nonce = randomFieldElement();
  const { label } = forward(model.weights, sample.features);
  const input = buildCircuitInput({ weights: model.weights, salt: model.salt, features: sample.features, nonce, label });

  const t0 = performance.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, join(outDir, 'zkinfer_mlp.wasm'), join(outDir, 'zkinfer_mlp_final.zkey'));
  const proveMs = performance.now() - t0;
  const t1 = performance.now();
  const ok = await snarkjs.groth16.verify(vk, publicSignals, proof);
  const verifyMs = performance.now() - t1;
  if (!ok) throw new Error('smoke test: proof did not verify');
  log(`smoke test: proved in ${proveMs.toFixed(0)} ms, verified in ${verifyMs.toFixed(0)} ms (label ${publicSignals[3]})`);

  const enc = encodeProof(proof);
  const fixture = {
    note: 'A real proof for the Rust verifier tests (programs/zkinfer/src/groth16.rs). Regenerated by npm run circuits.',
    proof,
    publicSignals,
    encoded: {
      proofA: toHex(enc.a),
      proofB: toHex(enc.b),
      proofC: toHex(enc.c),
      publicInputs: encodePublicSignals(publicSignals).map(toHex),
    },
    verifyingKey: (() => {
      const e = encodeVerifyingKey(vk);
      return { alpha: toHex(e.alpha), beta: toHex(e.beta), gamma: toHex(e.gamma), delta: toHex(e.delta), ic: e.ic.map(toHex) };
    })(),
  };
  writeFileSync(join(outDir, 'fixture.json'), JSON.stringify(fixture, null, 1));
  const info = JSON.parse(readFileSync(join(outDir, 'circuit.json'), 'utf8'));
  info.benchmark = { proveMs: Math.round(proveMs), verifyMs: Math.round(verifyMs), machine: `${process.platform}-${process.arch}` };
  writeFileSync(join(outDir, 'circuit.json'), JSON.stringify(info, null, 2));
}

async function main() {
  await compile();
  const ptau = await downloadPtau();
  const transcript = await setup(ptau);
  const { vk } = await exportArtifacts(ptau, transcript);
  await smokeTest(vk);
  log('done ✔');
}

main()
  .then(() => process.exit(0)) // snarkjs keeps worker threads alive; exit explicitly
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
