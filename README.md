# zkInfer

*This repository (`verisvm`) holds zkInfer: verifiable AI computation for the Solana Virtual Machine.*

**Cryptographically verifiable AI inference on Solana.** Instead of an AI provider saying "trust me, this
came from Model X", every response carries a **zero-knowledge proof** that the model whose weights are
committed on-chain produced this output on your input. A Solana program verifies the proof before the
provider gets paid, and your app verifies it again locally.

![Verified inference: customer app, protocol trace and provider console](docs/images/demo-verified.png)

- **Model registry:** providers commit to each model's weights (Poseidon hash, salted, immutable) on Solana.
- **Proof of inference:** a Groth16 circuit proves *committed model × committed input → committed output*.
  Weights and inputs stay private.
- **Escrow and settlement:** you pay into a per-request escrow. A valid proof pays the provider. An invalid
  one (substituted model, forged or tampered proof, replay) refunds you and slashes 2× the price from the
  provider's bond.
- **Verifier on Solana:** about 104k compute units per proof using the `alt_bn128` syscalls, constant in
  model size.

The demo serves a handwritten-digit classifier. **Model X** (premium, 96.4% accuracy) and **Model Y**
(cheap, 90.3%) agree on 91% of inputs, so you can't tell them apart from outputs alone. The proof can.

> Design, threat model, scalability analysis and research survey: **[ARCHITECTURE.md](ARCHITECTURE.md)**.
> Presenting this to an audience? See **[docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md)**.

---

## Quickstart

**Prerequisites** (macOS or Linux):

| Tool | Version | Install |
|---|---|---|
| Node.js | ≥ 20.18 (22 LTS recommended) | https://nodejs.org |
| Rust | stable | https://rustup.rs |
| Solana CLI (Agave) | 3.x / 4.x | https://solana.com/docs/intro/installation |
| Anchor | 1.1.x | `cargo install --git https://github.com/solana-foundation/anchor avm --force && avm install 1.1.2 && avm use 1.1.2` |
| Python 3 + numpy + scikit-learn | optional | only to retrain the models (`npm run train`) |

`circom` is built automatically into `.tools/` if it isn't installed.

```bash
npm run setup      # one time (~3–5 min): deps, circom, trusted setup, Anchor build, client codegen, tests
npm run dev        # validator + 2 provers + gateway + web app, then opens http://localhost:5173
```

`npm run dev` starts a fresh `solana-test-validator` with the program preloaded, two prover nodes, the
provider gateway (which registers the provider and verifying key on-chain) and the web app. Press Ctrl+C to
stop everything.

## The demo in 60 seconds

Use the numbered strip at the top of the page:

1. **Register Model X & Y.** The provider commits to both models' weights on Solana.
2. **Honest inference.** Pay 0.02 SOL. The provider runs Model X and proves it, Solana verifies it and pays
   the provider, and your browser re-verifies it (5/5 checks).
3. **Attack: model substitution.** The provider secretly runs the cheaper Model Y. The answer is probably
   identical, but the proof's commitment belongs to Model Y. **Rejected** (`ModelCommitmentMismatch`):
   you're refunded plus 0.04 SOL from the provider's bond, and the browser names the model that actually ran.
4. **Attack: forged commitment.** Model Y's proof is relabelled as Model X's: `InvalidProof`.
5. **Attack: tampered output.** The provider reports a different label: `InvalidProof`.
6. **Attack: replayed proof.** The provider reuses a cached proof: `InputCommitmentMismatch`.

You can also draw your own digit, pick any model, and flip the provider's behaviour in the **provider
console**. The **Solana ledger** tab shows every program transaction with its compute units and outcome,
read straight from the RPC.

![Model substitution caught](docs/images/demo-substitution-caught.png)

## Commands

| Command | What it does |
|---|---|
| `npm run setup [-- --fast] [-- --retrain]` | One-time build; `--fast` skips tests, `--retrain` retrains the models |
| `npm run dev [-- --register] [-- --keep-ledger] [-- --no-web] [-- --no-open]` | Run the full stack (`PROVER_REPLICAS=4 npm run dev` for more provers) |
| `npm run e2e` / `npm run e2e:stack` | Customer-side acceptance test of all five provider behaviours (against a running stack / self-booting) |
| `npm run load -- --users 8 --rounds 2` | Concurrency and throughput probe |
| `npm test` | Circuit ⇄ TypeScript equivalence, Rust verifier and LiteSVM program tests, core unit tests |
| `npm run train` | Retrain Model X / Y (Python) and recompute commitments |
| `npm run circuits` | Compile the circuit, fetch and checksum Powers of Tau, run phase 2, export keys |
| `npm run program:build` / `npm run codegen` | `anchor build`, then regenerate the typed Kit client from the IDL |
| `npm run ezkl` | Prove the same Model X with **EZKL** (Halo2-KZG from ONNX) and compare it with the Groth16 circuit (needs `pip install -r ml/ezkl/requirements.txt`) |
| `npm run doctor` | Check toolchain, artifacts and ports |

**Test status (2026-12-01):** circuit equivalence 5/5, core unit tests 9/9, Groth16 verifier 8/8 (valid proof, tampered label, swapped model commitment, off-curve and non-canonical inputs), LiteSVM program flow 7/7 (honest proof paid; substituted model rejected, refunded and slashed; replayed proof rejected; expiry refund; settle authorization; circuit-hash check), and a clean TypeScript typecheck. The Rust crates need rustc 1.89 or newer; without a local toolchain, run them in Docker:

```bash
docker run --rm -v "$PWD":/work -w /work rust:1.91 cargo test -p zkinfer --target-dir /tmp/target
```

## What gets verified, and by whom

| Check | Solana program | Your browser (`verifyInference`) |
|---|---|---|
| Groth16 proof is valid | ✔ (`alt_bn128` pairing) | ✔ (snarkjs, VK read from the chain) |
| Proof's model commitment = registry entry of the model you paid for | ✔ | ✔ and names the model that actually ran |
| Proof's input commitment = the one you escrowed | ✔ | ✔ (recomputes Poseidon(input ‖ nonce)) |
| Returned answer = proven output | records the label | ✔ (recomputes the output commitment) |
| Model card = on-chain metadata hash | | ✔ |

## Measured (Apple-silicon laptop, localnet)

| | |
|---|---|
| Circuit | 31,263 constraints (64→32→10 int8 MLP + Poseidon commitments) |
| Proving | ~1.1 s / inference (snarkjs, CPU) · proof 256 bytes |
| Verification | ~104,300 CU on-chain · 12 ms off-chain |
| End-to-end | ~1.5 s from request to on-chain verdict |
| Throughput | 64 verified inferences/min with 2 prover nodes (stateless, horizontally scalable) |

## EZKL interoperability

The project began from EZKL's model-switching paper (arXiv:2402.02675). `npm run ezkl` exports Model X to
ONNX, proves it with EZKL using `param_visibility="hashed"` (private weights, public Poseidon hash) and checks
that EZKL's logits are bit-identical to zkInfer's circuit. The measured comparison: Groth16 gives a 256 B
proof, ~1.1 s proving and a 26 MB key, and verifies **on Solana** in about 104k CU. EZKL gives a 17 KB proof,
~7.6 s proving and a 1.3 GB key, and verifies off-chain or on EVM; Solana support is on EZKL's roadmap. The
reasoning and the wrap-to-Groth16 path are in ARCHITECTURE.md §4.4.

## Repository layout

```
ml/                 training + int8 quantization (Python)           circuits/        circom circuit, build pipeline, tests
artifacts/          model files, samples, (generated) proving keys  programs/zkinfer Anchor program + LiteSVM tests
packages/core       commitments, MLP reference, encodings           packages/client  Codama Kit client, verifyInference
services/gateway    provider gateway (API, jobs, settlement, SSE)   services/prover  stateless Groth16 proving node
apps/web            React demo (customer · trace · provider · ledger)  scripts/      setup, dev orchestrator, e2e, load
```

## Troubleshooting

- **Port 8899 busy:** another validator is running. Stop it or set `RPC_PORT`; `npm run dev` reuses a
  validator that already has the zkInfer program loaded.
- **"Missing build artifacts":** run `npm run setup` (or the specific step it names).
- **Anchor version mismatch warnings:** use Anchor 1.1.2 (`avm use 1.1.2`).
- **Browser shows "gateway offline":** check the gateway's lines in the `npm run dev` output; it waits for
  the validator and the prover warm-up (a few seconds).
- Logs: `.localnet/validator.log`; everything else streams to the terminal.

## Security notes

This is a **localnet demo**. Keys in `.localnet/` and the browser's burner wallet are throwaway localnet
keys; nothing here should touch mainnet funds. The phase-2 trusted setup is a single-party contribution plus
a random beacon. Run a multi-party ceremony before production (see ARCHITECTURE.md §4.5). The program has not
been audited.

## License

MIT
