# zkInfer — Architecture

> **Verifiable AI inference on Solana.** A provider commits to a model's weights on-chain once; every
> paid inference then carries a zero-knowledge proof that *the committed model* produced *this output*
> on *the customer's input*. A Solana program verifies the proof before releasing payment, and the
> customer's own software verifies it again. Weights and inputs stay private.

| | |
|---|---|
| Problem | API customers can't tell which model actually served them (model substitution) |
| Mechanism | Poseidon weight commitment (registry) + Groth16 proof of inference + on-chain verification & escrow |
| Proof system | Groth16 over BN254 (circom 2.2 / snarkjs 0.7), verified with Solana `alt_bn128` syscalls |
| Demo model | 64→32→10 MLP (int8) on UCI handwritten digits; Model X 96.4% vs. cheaper Model Y 90.3% |
| Circuit | 31,263 R1CS constraints · 4 public signals · 2^15 Hermez Powers of Tau |
| Proof | 256 bytes, ~1.1 s to prove (laptop CPU), 12 ms to verify off-chain |
| On-chain verify | **~104,300 compute units** per proof (of 1.4 M per tx) |
| Settlement | Escrow per request; valid proof → provider paid; invalid → refund + 2× slash of provider bond |

---

## Contents

1. [Problem and goals](#1-problem-and-goals)
2. [System overview](#2-system-overview)
3. [End-to-end flow](#3-end-to-end-flow)
4. [Cryptographic design](#4-cryptographic-design)
5. [The Solana program](#5-the-solana-program)
6. [Off-chain services](#6-off-chain-services)
7. [Threat model and security analysis](#7-threat-model-and-security-analysis)
8. [Scalability](#8-scalability)
9. [From MNIST-scale to LLMs: roadmap](#9-from-mnist-scale-to-llms-roadmap)
10. [Integrating zkInfer as an AI provider](#10-integrating-zkinfer-as-an-ai-provider)
11. [Design decisions](#11-design-decisions)
12. [Research survey](#12-research-survey)
13. [Repository map](#13-repository-map)
14. [References](#14-references)

---

## 1. Problem and goals

When a developer pays for a specific model through an API, the only evidence of *which* model ran is the
provider's word. Providers have real incentives to cut costs by quietly serving a smaller, quantized, older
or otherwise cheaper model. This is measurable in practice: Gao, Liang and Guestrin found that **11 of 31**
commercial endpoints serving Llama models returned output distributions different from Meta's reference
weights [[R5]](#r5); Cai et al. show that output-based audits are query-hungry and defeated by subtle
substitutions, and that log-probability methods break under production non-determinism [[R4]](#r4).
EZKL's authors frame exactly this threat — "impossible to know if a provider switches out or changes the
model it's using at inference" — and propose checking each inference proof against a published weights
hash [[R1]](#r1). zkInfer builds that idea into a payment rail.

**Goals**

| # | Goal | How zkInfer meets it |
|---|------|----------------------|
| G1 | **Model identity**: the output came from the exact registered weights | Poseidon commitment to weights is a public signal; checked against an immutable on-chain registry entry |
| G2 | **Input binding**: the proof is about *my* input | Blinded input commitment escrowed on-chain by the user; must equal the proof's signal |
| G3 | **Output binding**: the answer I received is what the model computed | Output commitment (all logits + label) is a public signal; client recomputes it |
| G4 | **Privacy**: weights and inputs are not revealed | Weights, input and nonce are private witnesses; commitments are salted / blinded |
| G5 | **Trustless settlement**: pay only for proven work | Escrow PDA; the program verifies the Groth16 proof before paying; invalid proofs refund + slash |
| G6 | **Scalability** | Constant-size proofs and constant on-chain cost per inference, stateless horizontally-scaled provers, per-request state (parallel under Sealevel) |

**Non-goals (stated plainly).** A proof says *which* model computed an output, not that the model is good,
unbiased or "correct". It assumes the circuit faithfully encodes the advertised architecture (it is open
source and auditable) and that the Groth16 trusted setup was not subverted (§4.5).

---

## 2. System overview

```mermaid
flowchart LR
  subgraph Customer["Customer (client side)"]
    APP["Client app / SDK<br/>commits input · pays escrow<br/>verifies every proof"]
  end
  subgraph Provider["AI provider (provider side)"]
    GW["Provider gateway<br/>escrow check · inference<br/>proof orchestration · settlement"]
    PR["Prover cluster<br/>stateless Groth16 nodes"]
    MS["Model store<br/>private weights + salts"]
  end
  subgraph Solana["Solana"]
    PG["zkInfer program<br/>registry · VK store · escrow · verifier"]
  end
  APP -- "① commit input + escrow" --> PG
  APP -- "② input + nonce" --> GW
  GW --> MS
  GW -- "③ witness" --> PR
  PR -- "Groth16 proof" --> GW
  GW -- "④ submit proof" --> PG
  PG -- "⑤ verify → pay / refund + slash" --> PG
  GW -- "⑥ output + proof" --> APP
  PG -. "⑦ registry, VK, verdict (read-only)" .-> APP
```

| Component | Path | Trust | Responsibility |
|---|---|---|---|
| **zkInfer program** | `programs/zkinfer` (Anchor 1.1) | Trusted (code is law, open source) | Model registry, verifying-key store, per-request escrow, Groth16 verification, payout / refund / slash |
| **Circuit** | `circuits/src/*.circom` | Trusted after audit + setup | Encodes the statement "committed model on committed input yields committed output" |
| **Provider gateway** | `services/gateway` | **Untrusted** by customers | Fronts the provider's inference stack, validates escrows, runs models, orchestrates proving, submits proofs, streams events |
| **Prover nodes** | `services/prover` | Untrusted (only produce proofs) | Stateless witness generation + Groth16 proving; horizontally scalable |
| **Client SDK** | `packages/client`, `packages/core` | Runs on the customer's side | Commitments, escrow transactions, independent verification (`verifyInference`) |
| **Web app** | `apps/web` | Demo UI | Customer app, provider console and Solana ledger side by side |

**Trust boundary:** the customer trusts only (a) Solana consensus, (b) the open-source program and circuit,
and (c) the trusted setup. Everything the provider says is either checked against the chain or verified
cryptographically — the web app deliberately reads the registry, the verifying key and the verdict from an
RPC node, never from the provider's API.

---

## 3. End-to-end flow

```mermaid
sequenceDiagram
  autonumber
  participant U as Customer app
  participant S as zkInfer program (Solana)
  participant G as Provider gateway
  participant P as Prover node
  Note over G,S: Once per model: provider_register (bond), circuit_register (VK), model_register (commitment C_X)
  U->>U: nonce ← random; I = Poseidon(2, features ‖ nonce)
  U->>S: user_create_request(request_id, I, timeout) + price → escrow PDA
  U->>G: POST /v1/inference {request, model, features, nonce}
  G->>S: read escrow: pending? our model? I == Poseidon(features, nonce)?
  G->>G: run model X on features → logits, label
  G->>P: witness (weights, salt, features, nonce, label)
  P-->>G: π (256 B) + public signals [C, I, O, label]
  G->>S: provider_submit_proof(π, signals)
  S->>S: C == registry(X)? I == escrow? Groth16 pairing ✓? (~104k CU)
  alt valid
    S->>G: escrow → provider (status Verified, O + label recorded)
  else invalid
    S->>U: escrow refunded + 2× price slashed from provider bond (status Rejected)
  end
  G-->>U: output + π + signals (job API / SSE)
  U->>S: read VK, registry, verdict
  U->>U: snarkjs.verify(VK, π, signals); recompute I and O; compare C with registry
```

Latency on a laptop running `solana-test-validator`: ~0.4–0.75 s for the escrow transaction, ~1.1 s
proving, ~0.4 s settlement, i.e. **~1.5 s from request to on-chain verdict** for the provider and ~2.5 s
for the customer including their own escrow transaction (§8.1).

---

## 4. Cryptographic design

### 4.1 The statement

All arithmetic is in the BN254 scalar field `Fr`. The prover knows private
`W = (w1, b1, w2, b2)`, salt `s`, input `x ∈ [0,16]^64` and nonce `n` such that:

```
every weight in w1, w2 is an int8 in [-127, 128]          (range-checked)
C = PoseidonChain(1, pack8(w1 ‖ w2) ‖ b1 ‖ b2 ‖ s)        model commitment
I = PoseidonChain(2, x ‖ n)                               input commitment
h = ReLU(w1·x + b1)                                       exact integer arithmetic
z = w2·h + b2                                             logits
ℓ = first argmax(z)                                       predicted label
O = PoseidonChain(3, z ‖ ℓ)                               output commitment
```

Public signals, in order: **`[C, I, O, ℓ]`**. Everything else is private.

| Signal | Checked by | Against |
|---|---|---|
| `C` | program **and** client | the model's immutable registry entry (`Model.commitment`) |
| `I` | program **and** client | the user's escrowed `InferenceRequest.input_commitment` (client also recomputes it) |
| `O` | client | `PoseidonChain(3, returned logits ‖ returned label)` |
| `ℓ` | program records it; client compares | the label the provider returned |

The program enforces the same public-signal layout for every circuit (`[0]` model, `[1]` input,
`[2]` output, optional `[3]` label), which is what lets one program serve many model architectures.

### 4.2 Commitments

`PoseidonChain(tag, e₀…eₙ)` is a sponge over circomlib's `Poseidon(16)` (width 17, the most
constraint-efficient width circomlib offers): `state₀ = tag`, `stateₖ₊₁ = Poseidon16(stateₖ, chunkₖ)`
with 15 elements per chunk, zero-padded. Tags 1/2/3 domain-separate model, input and output commitments.
The TypeScript mirror (`packages/core/src/commitments.ts`, using `poseidon-lite`) is tested for bit-exact
agreement with real circuit witnesses (`circuits/test/circuit.test.ts`).

* **Hiding.** The model commitment includes a 248-bit random salt, so small models can't be
  brute-forced from `C`; the input commitment includes the user's 248-bit nonce, so the chain learns
  nothing about the input (and replays are useless: each request has a fresh `I`).
* **Binding.** Poseidon collision resistance. Values are canonical field elements (`< r`), checked
  on-chain, so byte-equality comparison of commitments cannot be aliased.
* **Packing (3.4× fewer constraints).** Hashing 2,411 field elements directly cost ~98k constraints. The
  circuit instead range-checks each int8 weight with an 8-bit decomposition of `w + 127` and packs 31 bytes
  into one field element (248 bits < r, so packing is injective). Weights cost ~8 constraints each instead
  of ~40, and the circuit dropped from **105,484 → 31,263 constraints** (proving 6.8 s → 1.1 s,
  proving key 156 MB → 26 MB). The same idea is what EZKL's `param_visibility = "hashed"` /
  `"polycommit"` options address [[R1]](#r1) [[R9]](#r9).

### 4.3 The circuit

`circuits/src/zkinfer_mlp.circom` — templates `PoseidonChain`, `PackInt8`, `SignedReLU`, `ArgMax`,
`ZkInferMLP(IN, HID, OUT)`; instantiated as `ZkInferMLP(64, 32, 10)` in `main.circom`.

| Part | Technique | ≈ Constraints |
|---|---|---|
| Model commitment | 2,368 int8 range checks + packing (linear) + 8 Poseidon16 | 18,944 + 4,872 |
| Input commitment | 65 elements → 5 Poseidon16 | 3,045 |
| Output commitment | 11 elements → 1 Poseidon16 | 609 |
| Matrix products | one multiplication gate per weight | 2,368 |
| ReLU ×32 | 32-bit decomposition of `a + 2³¹`; sign bit selects | 1,056 |
| ArgMax | one-hot hint, selection, 40-bit range checks on `max − zᵢ − [i < ℓ]` | ~430 |
| **Total** | | **31,263** |

* **Quantization.** `ml/train.py` trains with scikit-learn, then quantizes per layer to symmetric int8 with
  integer biases at accumulator scale. No rescaling happens inside the circuit (argmax is invariant to
  positive scaling), so the integer pipeline is exact. The Python, TypeScript and circuit forward passes
  are bit-identical (tested). Worst-case magnitudes over the whole input domain are checked against the
  circuit's range checks at export time.
* **Deterministic argmax.** The prover supplies the label as a hint; the circuit enforces `z_ℓ > zᵢ` for
  `i < ℓ` and `z_ℓ ≥ zᵢ` for `i ≥ ℓ` (first maximum), so ties can't be exploited.
* **Soundness hygiene.** All range checks use `Num2Bits` well below the field size; every signal used in a
  product is constrained; witness-only assignments (`<--`) are followed by constraints.

### 4.4 Why Groth16 (and where EZKL fits)

The brief suggested "something like EZKL". EZKL is the most mature general zkML toolchain (ONNX → Halo2
circuits with KZG commitments, configurable public/private/hashed visibility, EVM verifiers) [[R1]](#r1) [[R9]](#r9),
and the paper this project started from used it. But EZKL's own documentation lists Solana verification as
*planned* [[R10]](#r10): its proofs verify off-chain, in browsers and on EVM chains, not on Solana. A Halo2-KZG
verifier needs dozens of MSM terms, transcript hashing and big-integer field arithmetic in BPF, which
doesn't fit a 1.4 M CU transaction without multi-transaction state machines.

Solana does natively support **BN254 pairings** through the `alt_bn128` syscalls, which is exactly what a
Groth16 verifier needs. Groth16 is what Light Protocol's ZK Compression verifies on mainnet every slot
[[R12]](#r12), and what SP1 and RISC Zero wrap their STARKs into for Solana (`sp1-solana`, Bonsol)
[[R13]](#r13) [[R14]](#r14).

| | Groth16 / BN254 (zkInfer) | Halo2-KZG (EZKL) | PLONK / fflonk | zkVM (SP1 / RISC Zero) |
|---|---|---|---|---|
| Verify natively on Solana today | **Yes** (~104k CU) | No (planned upstream) | Possible, higher CU | Yes, via Groth16 wrap |
| Proof size | **256 B** | ~20 KB (MLP) to ~0.7 MB (nanoGPT) [[R1]](#r1) | < 1 KB | 256 B (wrapped) |
| Setup | per-circuit phase 2 | universal (KZG SRS) | universal | universal / transparent |
| Prover cost | low for small circuits | good, lookups help big nets | moderate | high (general-purpose CPU) |
| Authoring | hand-written circuit | **automatic from ONNX** | hand-written | ordinary Rust |

**Measured side by side.** `ml/ezkl/prove_with_ezkl.py` proves the *same* Model X weights on the *same*
input with EZKL 23.0.5 (`param_visibility="hashed"`, so weights are private and their Poseidon hash is public),
using the public KZG SRS. EZKL's logits are bit-identical to zkInfer's circuit. On the same laptop:

| Same model, same input | zkInfer circuit (Groth16) | EZKL (Halo2-KZG, auto-compiled from ONNX) |
|---|---|---|
| Proof size | **256 B** | 17.4 KB |
| Proving time | **~1.1 s** | ~7.6 s (2^17 rows) |
| Proving key | **26 MB** | 1.3 GB |
| Verification | ~104k CU on Solana / 12 ms off-chain | 63 ms off-chain (not yet on Solana) |
| Authoring effort | hand-written circuit | **zero**: ONNX in, circuit out |

So EZKL is the faster route to *coverage* (any ONNX model), and a tight Groth16 circuit is the cheaper
route to *settlement on Solana*. The design keeps both open.

**How EZKL slots in.** The architecture is proof-system agnostic at the boundaries: the registry stores a
commitment and a verifying key, the program checks a fixed public-signal layout, and the gateway calls a
prover over HTTP. An EZKL backend can be added as another prover type, with three routes on-chain:
(1) wrap the Halo2 proof in a Groth16 proof (an SP1/RISC Zero guest running EZKL's verifier, or a Halo2 →
Groth16 aggregation circuit) and verify that here; (2) a native Halo2-KZG verifier program split across
transactions; (3) verify EZKL off-chain/on zkVerify [[R11]](#r11) and settle optimistically with a dispute
window. Route (1) keeps the on-chain cost at a constant ~100k CU regardless of model size.

### 4.5 Trusted setup

* **Phase 1:** `powersOfTau28_hez_final_15.ptau` from the Hermez/iden3 ceremony (54 contributions + a
  random beacon), downloaded from the URL listed in the snarkjs README and verified against its published
  blake2b-512 checksum (`circuits/build.ts` picks the smallest ceremony that fits the circuit).
* **Phase 2 (per circuit):** `newZKey` → a fresh random contribution → a random beacon, recorded in
  `circuits/build/setup-transcript.json`. **For production**, run a multi-party phase-2 ceremony
  (soundness holds if any one participant is honest), publish the transcript, and pin the verifying-key
  hash in documentation — or move to a universal-setup scheme.
* The verifying key is **content-addressed on-chain**: the circuit PDA is derived from
  `sha256(vk)`, and the program recomputes the hash at registration. Anyone can check that a model points
  at the audited circuit.

### 4.6 Encodings

Solana's syscalls use Ethereum's EIP-196/197 big-endian layout: G1 = `x‖y`, G2 = `x.c1‖x.c0‖y.c1‖y.c0`
(imaginary part first; snarkjs stores `[c0, c1]`, so halves are swapped). Unlike `groth16-solana`, the
program negates proof A itself (`q − y`), so clients submit snarkjs proofs unmodified. Encoders and decoders
live in `packages/core/src/groth16.ts`; the client rebuilds a snarkjs verifying key *from on-chain bytes*
for local verification.

---

## 5. The Solana program

Anchor 1.1.2, program id `ZKiN3UvySY65opexw78BVbdHuJP9VyKxRtgvfxRKvQA` (localnet vanity key in
`programs/zkinfer/keys`). Typed TypeScript client generated from the IDL with Codama
(`packages/client/src/generated`).

### 5.1 Accounts

| Account | Seeds | Size | Key fields |
|---|---|---|---|
| `Provider` | `["provider", authority]` | 229 B | authority, **bond_lamports**, verified / rejected counts, earned, slashed, name, endpoint |
| `Circuit` | `["circuit", sha256(vk)]` | 1,146 B | vk_hash, α (G1), β/γ/δ (G2), IC[] (≤ 9 G1), num_public_inputs |
| `Model` | `["model", provider, model_id]` | 282 B | **commitment** (immutable), circuit, price_lamports, metadata_hash (sha256 of model card), active |
| `InferenceRequest` | `["request", user, request_id]` | 235 B | user, provider, model, **input_commitment**, amount (escrow), status, reject_reason, output_commitment, output_label, slots |

Sizes include Anchor's 8-byte discriminator. Rent is a refundable deposit; `user_close_request` reclaims it.
Request fields are fixed-size, so `getProgramAccounts` can filter by user (offset 8), provider (40) or
model (72).

### 5.2 Instructions

| Instruction | Signer | Checks | Effect | CU (measured) |
|---|---|---|---|---|
| `provider_register(name, endpoint, bond)` | provider authority | bond ≥ 0.1 SOL, string lengths | creates Provider PDA, deposits bond | ~10.6k |
| `circuit_register(vk_hash, name, vk_bytes)` | anyone | length, 3 ≤ #public ≤ 8, **sha256(vk) == vk_hash** | creates content-addressed Circuit | ~12.9k |
| `model_register(model_id, name, version, commitment, metadata_hash, price)` | provider authority | commitment < r, price > 0 | creates **immutable** Model binding | ~15.1k |
| `model_set_active(active)` | provider authority | `has_one` | pause / resume new requests | small |
| `user_create_request(request_id, input_commitment, timeout_slots)` | user | model active, commitment < r, 10 ≤ timeout ≤ 216k slots | creates request PDA, escrows the price | ~11.7k |
| `provider_submit_proof(A, B, C, public_inputs)` | provider authority | request pending & not expired; account relations | **verify** → pay, or refund + slash | **~104.3k** (valid) / ~12.5k (commitment mismatch) |
| `public_refund_expired()` | anyone | pending and past `expires_slot` | refund escrow to the user | small |
| `user_close_request()` | user | not pending | close account, return rent | small |

`provider_submit_proof` evaluates, in order: public-signal count → `C == model.commitment`
(`ModelCommitmentMismatch`) → `I == request.input_commitment` (`InputCommitmentMismatch`) → Groth16
(`InvalidProof`; malformed points or non-canonical scalars → `MalformedProof`). A failed check does **not**
abort the transaction: the rejection, its reason and the slash are committed as a permanent record.

### 5.3 Groth16 on `alt_bn128`

`programs/zkinfer/src/groth16.rs` (about 100 lines) computes `vk_x = IC₀ + Σ pubᵢ·ICᵢ₊₁` with one
`alt_bn128_g1_multiplication_be` + `alt_bn128_g1_addition_be` per public input, negates A, and checks
`e(−A,B)·e(vk_x,γ)·e(C,δ)·e(α,β) = 1` with a single 4-pair `alt_bn128_pairing_be` call. Public inputs are
rejected unless canonical (`< r`). The same code runs on the host via solana-bn254's arkworks backend, so
it is unit-tested against a real snarkjs proof (8 tests) and end-to-end on the SBF binary with LiteSVM
(7 tests).

### 5.4 Request lifecycle and economics

```mermaid
stateDiagram-v2
  [*] --> Pending: user_create_request (price escrowed)
  Pending --> Verified: provider_submit_proof ✓ → price to provider
  Pending --> Rejected: provider_submit_proof ✗ → refund + 2× price slashed to user
  Pending --> Expired: public_refund_expired (after timeout) → refund
  Verified --> [*]: user_close_request (rent back)
  Rejected --> [*]: user_close_request
  Expired --> [*]: user_close_request
```

Cheating is never profitable: a substituted or forged proof is rejected (no revenue, and a slash of
2× the price), and staying silent earns nothing (the user reclaims the escrow after the timeout). The only
way to get paid is to produce a valid proof for the committed model on the committed input. In production
the bond should scale with expected volume, and unbonding should have a delay so a provider can't withdraw
ahead of pending rejections.

### 5.5 Parallelism and state growth

Settlements only write the request PDA, the user, the provider's PDA and the provider's fee payer, and only
read the model and circuit accounts. Requests for different providers therefore execute in parallel under
Sealevel; read-only accounts (models, verifying keys) never contend. On-chain storage per inference is a
235-byte account whose rent is returned on close; the transaction history and Anchor events remain as the
permanent audit trail.

---

## 6. Off-chain services

### 6.1 Provider gateway (`services/gateway`)

The integration point for a provider. It is a Fastify server with a job pipeline, a Solana adapter, a
prover load-balancer and an event hub.

| Endpoint | Purpose |
|---|---|
| `GET /v1/config` · `/v1/models` · `/v1/circuit` · `/v1/samples` | Program id, model cards (+ card hash), circuit facts |
| `POST /v1/inference` → `202 {jobId}` | Body: `{request, model, features, nonce}`; validated against the escrow on-chain |
| `GET /v1/jobs/:id` | Stage, output, proof, public signals, tx signature, verdict, timings |
| `GET /v1/events` | Server-Sent Events stream (job stages, registrations, prover health) |
| `GET /admin/state` · `POST /admin/behavior` · `POST /admin/models/:id/register` | Provider console (optional bearer `ADMIN_TOKEN`) |

Pipeline per job: **validate** (escrow exists, pending, ours, `I` matches) → **infer** → **prove** (least
loaded prover, failover on network errors) → **settle** (`provider_submit_proof` with a 300k CU budget) →
**report**. On startup the gateway funds its localnet wallet, registers the provider (with bond) and the
circuit if missing, and optionally registers the models (`AUTO_REGISTER_MODELS`).

*Demo-only:* `POST /admin/behavior` switches the provider into one of four attacks (§7.2). Each attack is
applied where a real cheater would apply it. Nothing is simulated on the verification side.

### 6.2 Prover nodes (`services/prover`)

Each node keeps the WASM witness generator and the proving key in memory, proves one job at a time (snarkjs
already parallelises MSMs across cores) and queues the rest. It warms up at boot with an all-zero witness.
Nodes hold no keys and no state, so any number can sit behind the gateway or a queue.

### 6.3 Client SDK and web app

`@zkinfer/client` exposes `createEscrowedRequest`, registry queries and **`verifyInference`**, which runs
five independent checks: proof validity under the on-chain VK, model identity (and which registered model
the proof *actually* belongs to), input binding, output binding, and the on-chain verdict. The web app
(`apps/web`) shows the three roles side by side: **customer** (wallet, model registry, drawing pad,
verification checklist), **protocol trace** (every step across customer / provider / Solana, including what
the provider hides), and **provider console** (on-chain reputation, model registration, behaviour switch,
prover cluster, live log). A **Solana ledger** tab reads every program transaction, its compute units and
outcome straight from the RPC.

---

## 7. Threat model and security analysis

### 7.1 Adversaries

| Adversary | Capabilities assumed |
|---|---|
| Malicious provider | Arbitrary code in gateway and provers; chooses which model to run; can craft any proof bytes and public signals; controls timing |
| Malicious user | Arbitrary transactions; may try to get free inference or grief the provider |
| Third parties | Observe the mempool and chain; front-run; submit transactions |
| Compromised RPC | May lie to a client that trusts it (mitigate with multiple RPCs or a light client) |

### 7.2 Attacks and defences

| Attack | Defence | Where it fails |
|---|---|---|
| **Model substitution** (serve cheaper Model Y, prove it honestly) | `C` must equal the registry entry for the model paid for | Program: `ModelCommitmentMismatch`; client identifies Model Y from its commitment |
| **Forged commitment** (Y's proof relabelled with X's commitment) | Public signals are bound by the Groth16 pairing equation | Program: `InvalidProof` |
| **Tampered output** (report a different label) | Label and output commitment are public signals; client recomputes `O` | Program: `InvalidProof`; client: output mismatch |
| **Replayed / precomputed proof** | Fresh user nonce in `I`, escrowed on-chain | Program: `InputCommitmentMismatch` |
| **Silent provider** (take escrow, never answer) | Funds sit in the program's PDA, not with the provider | `public_refund_expired` returns the escrow |
| **Swap the verifying key** | Circuit PDA = sha256(vk); model ↔ circuit binding is immutable | Registration fails / clients see a different VK hash |
| **Re-point a model at new weights** | No instruction mutates `Model.commitment` | New weights need a new model id (visible in the registry) |
| **Misleading model card** | sha256(card) stored on-chain as `metadata_hash` | Client flags the mismatch (`card hash ✓/✗`) |
| **Griefing** (outsider submits junk to slash a provider) | `provider_submit_proof` requires the provider authority's signature | Transaction refused |
| **Malleability / non-canonical encodings** | Scalars < r required; points validated by syscalls; commitments compared canonically | `MalformedProof` |
| **Double settlement** | Request must be `Pending`; status transitions are final | Second submission refused |
| **Front-running a valid proof** | Payment goes to the request's provider regardless of who observes it | Nothing to steal |

Every row except the last four is exercised end-to-end by `npm run e2e`, by the LiteSVM tests and live in the web app.

### 7.3 What the proof does *not* guarantee

* That the model is accurate, fair or safe. It guarantees identity, not quality. (Pair it with
  verifiable *evaluations* over a benchmark under the same commitment, as in [[R1]](#r1).)
* That the circuit implements the advertised architecture. This is an audit question; the circuit is about
  230 lines of open circom, and the TS/Python/circuit equivalence tests make divergence detectable.
* Setup security (§4.5) and RPC honesty for clients that verify against a single RPC.
* **Privacy** is for weights and inputs. The predicted label is public on-chain in this demo; drop
  signal `[3]` to keep outputs private (the commitment `O` already binds them).

---

## 8. Scalability

### 8.1 Measured (Apple-silicon laptop, 12 cores; localnet)

| Metric | Value |
|---|---|
| Circuit / proving key / witness WASM | 31,263 constraints · 26.2 MB · 4.0 MB |
| Trusted setup (phase 2, once per circuit) | ~80 s |
| Proving, warm (snarkjs, CPU) | ~1.1–1.2 s per inference |
| Verification off-chain (Node) / in browser incl. hashing | 12 ms / 20–90 ms |
| **On-chain verification** | **104,317–104,531 CU** (constant w.r.t. model size); cheap rejections ~12.5k CU |
| Proof + public inputs on the wire | 256 B + 4 × 32 B (`provider_submit_proof` tx ≈ 0.8 KB) |
| Single request, provider side (escrow check → on-chain verdict) | ~1.4–1.5 s |
| 16 concurrent paid requests, **2 prover nodes** | **64 verified inferences/min**, p50 5.7 s e2e, 8/8 split |
| Same, **4 prover nodes on the same laptop** | 73 / min, p50 6.2 s, 4/4/4/4 split (CPU-bound: all nodes share one machine) |

Reproduce with `npm run e2e -- --with-stack` and `npm run load -- --users 8 --rounds 2`.

### 8.2 Scaling dimensions

**Proving (the bottleneck).** Provers are stateless, so throughput scales with nodes. On separate machines
each node adds about one proof per 1.1 s for this circuit; on one machine they contend for cores (above).
Next steps, in order of effort:
* native provers ([rapidsnark] / ICICLE GPU MSMs), typically an order of magnitude faster than snarkjs;
* a queue (Redis Streams / NATS / SQS) between gateway and provers, with autoscaling on queue depth;
* outsourcing to proof markets (Succinct Prover Network, Boundless) for burst capacity.

**Verification on Solana.** Cost is constant (~104k CU) because Groth16 proofs and the public-signal
layout are fixed-size, independent of model size. With 100 M-CU blocks (SIMD-0286, live since July 2026)
[[R15]](#r15) the chain has headroom for hundreds of verifications per 400 ms block. A **single provider**
is bounded by the per-account write limit (12 M CU per writable account per block, left unchanged by SIMD-0286 [[R15]](#r15)), because every
settlement write-locks its fee payer and Provider PDA: ≈ 12M / 105k ≈ **114 settlements per block**
(about 285/s). Beyond that:
* use several submitter keys and shard the provider's statistics (or move them to events plus an indexer);
* **aggregate**: verify one proof for N inferences. SnarkPack aggregates 8,192 Groth16 proofs in 8.7 s with
  logarithmic verification [[R16]](#r16), and recursive wrapping (Halo2-KZG aggregation or a zkVM verifying N
  proofs, then a final Groth16) gives one constant-cost verification per batch. Per-request escrows are then
  settled from a Merkle root of batch results.

**Transaction size.** A settlement is ~0.8 KB, well inside the 1,232-byte legacy limit. v1 transactions
(4,096 bytes, SIMD-0385, live on mainnet since September 2026) [[R17]](#r17) leave room for bigger
public-signal vectors, batched settlements or larger verifying keys in one transaction.

**State.** 235 bytes per request with rent returned on close, so live state is bounded by in-flight
requests, not history. Indexers consume Anchor events for analytics.

**Gateway.** Stateless apart from in-memory job views; replicate behind a load balancer, move jobs and
events to Redis/NATS, and pin each job to an idempotency key (the request PDA).

**Model size.** Constraints grow roughly with parameter count (about 9 constraints per weight here:
8 for the packing range check plus 1 multiplication). Groth16 with snarkjs stays practical up to roughly
10⁶–10⁷ constraints. Beyond that, lookup and sum-check provers win (§9).

### 8.3 Capacity planning (rule of thumb)

```
proofs/s per provider ≈ min( prover_nodes / t_prove ,  114 settlements/block ÷ 0.4 s ,  RPC submit rate )
cost per inference    ≈ 5,000 lamports (signature) + priority fee + ~104k CU + rent float (refunded)
```

---

## 9. From MNIST-scale to LLMs: roadmap

Full ZK proofs of large-model inference are improving fast but are still far from per-request
practicality:

| System | Result |
|---|---|
| EZKL (Halo2-KZG) | nanoGPT, 250k params: 9.4 M constraints, 2,781 s to prove, 219 GB proving key [[R1]](#r1) |
| zkLLM (CCS 2024) | 13 B-parameter LLM inference proved in under 15 minutes, proof < 200 kB (CUDA) [[R6]](#r6) |
| DeepProve-1 (Lagrange) | First full GPT-2 inference proof; open-sourced June 2026 [[R7]](#r7) |
| zkPyTorch (Polyhedra) | VGG-16 ≈ 2.2 s/image; Llama-3 8B ≈ 150 s/token (single CPU core) [[R8]](#r8) |
| ZKTorch / Jolt Atlas | Proof accumulation, and lookup + sum-check provers on ONNX graphs [[R18]](#r18) [[R19]](#r19) |

A practical path for an API provider:

1. **Now: full ZK for small and medium models.** These are classifiers, rerankers, embedding heads,
   scoring and fraud models and policy networks. They use exactly this architecture.
2. **Commit to large weights the same way** (a Merkle or Poseidon commitment per layer) and **prove
   randomly sampled requests or layers**. The customer escrows; the provider is challenged on a random
   subset and must prove it or be slashed. Expected-value economics deter substitution at a fraction of
   the cost.
3. **Hybrid with TEEs.** Run the model in GPU confidential computing (H100/H200: under 5% overhead for
   typical LLM queries [[R20]](#r20)). The enclave attests to the weight commitment, and the attestation is
   verified or relayed on-chain. Cai et al. recommend TEEs as the practical defence against substitution
   today [[R4]](#r4). ZK proofs remain the trust-minimised path as provers improve.
4. **Optimistic and activation-hash schemes as cheap first lines.** TOPLOC commits to activations with
   locality-sensitive hashes (258 bytes per 32 tokens, about 100× faster validation than re-running the model)
   [[R3]](#r3); opML settles disputes with fraud proofs [[R21]](#r21). Disputes escalate to a ZK proof or
   re-execution.
5. **Aggregation and proof markets** (§8.2) make per-request on-chain cost negligible.

The on-chain interface (registry → commitment → verifying key → escrow → verdict) stays the same across all
of these. Only the circuit and verifying key behind a model change.

---

## 10. Integrating zkInfer as an AI provider

1. **Register.** Post a bond (`provider_register`), publish the circuit's verifying key
   (`circuit_register`, content-addressed) and commit to each served model (`model_register` with the
   Poseidon commitment, price and model-card hash). Commitments are immutable, so each new checkpoint is a
   new model id.
2. **Route.** Put the gateway in front of the inference stack, or embed its pipeline: for each paid request,
   validate the escrow, run the model, send the witness to the prover pool and submit the proof.
3. **Respond.** Return the normal API response plus a verifiable receipt: `{output, proof, publicSignals,
   request, txSignature}`. This can go in headers such as `X-ZkInfer-Request`, `X-ZkInfer-Proof` and
   `X-ZkInfer-Commitment` for drop-in compatibility. Customers call `verifyInference` from
   `@zkinfer/client`.
4. **Operate.** Keep the authority key in an HSM/KMS signer. Use separate submitter keys for throughput.
   Monitor proving latency against request timeouts, alert on any `Rejected` status, and keep the bond sized
   to your outstanding requests.
5. **Price.** Fold proving cost (CPU/GPU seconds), about 104k CU of verification and fees into the
   per-request price. Settling verified-only revenue is the product's guarantee.

---

## 11. Design decisions

| Decision | Alternatives considered | Why |
|---|---|---|
| Groth16 / BN254 | EZKL Halo2-KZG, PLONK, STARK + wrap | Native `alt_bn128` verification on Solana at ~104k CU; 256-byte proofs |
| Hand-written circom MLP | EZKL / keras2circom auto-compilation | Constraint-optimal (packing, hint-checked argmax) and auditable; the proof boundary is generic |
| Weights private, commitment public | Public weights | Providers keep IP private; the salt prevents brute force; still binding |
| Fixed public-signal layout `[C, I, O, label…]` | Per-circuit custom checks | One program serves every model architecture; VKs are data, not code |
| Verifying keys stored in accounts, content-addressed | Hard-coded VK per program | New architectures need no redeploy; anyone can audit which key a model uses |
| Rejections recorded, not reverted | Revert the tx | A permanent slashable record; refund and compensation in the same transaction |
| Escrow per request (PDA) | Global vault | No hot write lock; isolates risk; parallel settlement |
| Anchor + Codama Kit client | Native / Pinocchio, hand-written client | IDL as product artifact; typed client; the verifier dominates CU anyway |
| Stateless prover nodes over HTTP | In-process proving | Horizontal scaling, isolation, failover; GPU nodes can be swapped in |
| Local verification in the client | Trust the program's verdict only | Defence in depth; works even before settlement; identifies the substituted model |

---

## 12. Research survey

**zkML frameworks and results**
* *Verifiable evaluations of ML models using zkSNARKs* (South, Camuto, …, Morton, Pentland; 2024). This is
  the EZKL team's paper and the starting point for this project. It covers proofs of inference plus a
  published weights hash as a defence against model switching, and benchmarks models from regression to
  nanoGPT [[R1]](#r1).
* *Scaling up Trustless DNN Inference with Zero-Knowledge Proofs* (Kang, Hashimoto, Stoica, Sun; 2022). The
  first ImageNet-scale ZK-SNARK verification of inference [[R2]](#r2).
* zkLLM (CCS 2024) [[R6]](#r6), DeepProve (Lagrange) [[R7]](#r7), zkPyTorch (Polyhedra) [[R8]](#r8),
  ZKTorch (parallel proof accumulation) [[R18]](#r18), Jolt Atlas (lookup + sum-check on ONNX) [[R19]](#r19).
  For a broad overview see the 2025 survey of ZK-based verifiable ML [[R22]](#r22).

**Model-substitution auditing without ZK**
* Model Equality Testing found that 11 of 31 endpoints deviated from reference weights [[R5]](#r5).
* *Are You Getting What You Pay For?* (UC Berkeley, NeurIPS 2025) shows software-only audits are
  unreliable and proposes TEEs [[R4]](#r4).
* TOPLOC (Prime Intellect, ICML 2025) uses locality-sensitive hashes of activations for trustless
  verifiable inference [[R3]](#r3).
* opML: optimistic ML with interactive fraud proofs [[R21]](#r21).
* GPU confidential computing: an H100 benchmark shows under 5% overhead for most LLM queries [[R20]](#r20).

**Verifying proofs on Solana**
* `alt_bn128` add / mul / pairing and `sol_poseidon` (circom-compatible Poseidon) syscalls. Typical Groth16
  verification costs 170k–500k CU depending on public-input count [[R23]](#r23). zkInfer's 4-input
  verifier uses ~104k.
* Light Protocol's `groth16-solana`, which secures ZK Compression on mainnet [[R12]](#r12); `sp1-solana`
  [[R13]](#r13); Bonsol (RISC Zero) [[R14]](#r14).
* Network limits: 100 M-CU blocks (SIMD-0286) [[R15]](#r15); 4,096-byte v1 transactions (SIMD-0385)
  [[R17]](#r17).

**Aggregation:** SnarkPack [[R16]](#r16). **Alternative verification venue:** zkVerify's EZKL pallet
[[R11]](#r11).

---

## 13. Repository map

```
zkinfer/
├── ARCHITECTURE.md · README.md · docs/DEMO_SCRIPT.md
├── ml/                      train.py (scikit-learn → int8 quantization → model files) · ezkl/ (same model proven with EZKL)
├── artifacts/               models/*.json (private weights + salt), model-cards.json, samples.json
│   └── circuit/             (generated) wasm, proving key, verification_key.json, circuit.json, fixture.json
├── circuits/
│   ├── src/                 zkinfer_mlp.circom (templates) · main.circom (64×32×10)
│   ├── build.ts             compile → ptau (checksummed) → phase 2 → export → smoke test
│   └── test/                circuit ⇄ TypeScript equivalence tests
├── programs/zkinfer/        Anchor program: instructions/, state.rs, groth16.rs, tests/flow.rs (LiteSVM)
├── packages/
│   ├── core/                field math, Poseidon commitments, integer MLP, preprocessing, Groth16 encodings, protocol types
│   └── client/              Codama-generated Kit client + tx helpers, registry queries, verifyInference, escrow actions
├── services/
│   ├── gateway/             provider gateway (Fastify): jobs, chain adapter, prover pool, SSE, admin
│   └── prover/              stateless proving node (snarkjs)
├── apps/web/                React + Vite demo: customer app · protocol trace · provider console · ledger · docs
└── scripts/                 setup.sh · dev.mjs (orchestrator) · e2e.ts · load.ts · codegen.mjs · commit-models.ts · doctor.sh
```

---

## 14. References

<a id="r1"></a>**[R1]** T. South, A. Camuto, S. Jain, S. Nguyen, R. Mahari, C. Paquin, J. Morton, A. Pentland. *Verifiable evaluations of machine learning models using zkSNARKs.* arXiv:2402.02675, 2024. https://arxiv.org/abs/2402.02675

<a id="r2"></a>**[R2]** D. Kang, T. Hashimoto, I. Stoica, Y. Sun. *Scaling up Trustless DNN Inference with Zero-Knowledge Proofs.* arXiv:2210.08674, 2022. https://arxiv.org/abs/2210.08674

<a id="r3"></a>**[R3]** J. M. Ong et al. (Prime Intellect). *TOPLOC: A Locality Sensitive Hashing Scheme for Trustless Verifiable Inference.* ICML 2025. https://arxiv.org/abs/2501.16007

<a id="r4"></a>**[R4]** W. Cai, T. Shi, X. Zhao, D. Song. *Are You Getting What You Pay For? Auditing Model Substitution in LLM APIs.* NeurIPS 2025. https://arxiv.org/abs/2504.04715

<a id="r5"></a>**[R5]** I. Gao, P. Liang, C. Guestrin. *Model Equality Testing: Which Model Is This API Serving?* ICLR 2025. https://arxiv.org/abs/2410.20247

<a id="r6"></a>**[R6]** H. Sun, J. Li, H. Zhang. *zkLLM: Zero Knowledge Proofs for Large Language Models.* ACM CCS 2024. https://arxiv.org/abs/2404.16109

<a id="r7"></a>**[R7]** Lagrange Labs. *DeepProve-1: The First zkML System to Prove a Full LLM Inference.* https://lagrange.dev/blog/deepprove-1

<a id="r8"></a>**[R8]** Polyhedra. *zkPyTorch: Verifiable PyTorch with Zero-Knowledge Proofs* (2025). https://blog.polyhedra.network/zkpytorch/ · https://eprint.iacr.org/2025/535

<a id="r9"></a>**[R9]** EZKL documentation and source (Halo2/KZG zkML from ONNX; visibility settings). https://docs.ezkl.xyz · https://github.com/zkonduit/ezkl

<a id="r10"></a>**[R10]** EZKL docs, *Verify*: "Support for Solana verification is planned for future releases." https://docs.ezkl.xyz/getting-started/verify/

<a id="r11"></a>**[R11]** zkVerify, *EZKL Verifier pallet.* https://docs.zkverify.io/architecture/verification_pallets/ezkl

<a id="r12"></a>**[R12]** Light Protocol, *groth16-solana* (Groth16 verification with Solana `alt_bn128` syscalls). https://github.com/Lightprotocol/groth16-solana

<a id="r13"></a>**[R13]** Succinct, *sp1-solana* (Groth16-wrapped SP1 proofs verified on Solana). https://docs.rs/crate/sp1-solana

<a id="r14"></a>**[R14]** Bonsol, verifiable computation on Solana with RISC Zero. https://solanacompass.com/projects/bonsol

<a id="r15"></a>**[R15]** Solana, *100M CU blocks (SIMD-0286)*, mainnet July 29, 2026 (epoch 1009); max writable-account CU unchanged at 12M. https://solana.com/upgrades/100m-cu-blocks

<a id="r16"></a>**[R16]** N. Gailly, M. Maller, A. Nitulescu. *SnarkPack: Practical SNARK Aggregation.* FC 2022. https://eprint.iacr.org/2021/529

<a id="r17"></a>**[R17]** *Transaction V1 (SIMD-0385) live on Solana mainnet at epoch 1035* (Sept 2026), 4,096-byte transactions. https://solanacompass.com/news/transaction-v1-simd-0385-is-live-on-solana-mainnet-at-epoch-1035

<a id="r18"></a>**[R18]** B. Chen et al. *ZKTorch: Compiling ML Inference to Zero-Knowledge Proofs via Parallel Proof Accumulation.* arXiv:2507.07031, 2025. https://arxiv.org/abs/2507.07031

<a id="r19"></a>**[R19]** ICME Labs. *Jolt Atlas: Verifiable Inference via Lookup Arguments in Zero Knowledge.* arXiv:2602.17452, 2026. https://arxiv.org/abs/2602.17452

<a id="r20"></a>**[R20]** *Confidential Computing on NVIDIA H100 GPU: A Performance Benchmark Study.* arXiv:2409.03992, 2024. https://arxiv.org/abs/2409.03992

<a id="r21"></a>**[R21]** *opML: Optimistic Machine Learning on Blockchain.* arXiv:2401.17555, 2024. https://arxiv.org/abs/2401.17555

<a id="r22"></a>**[R22]** *A Survey of Zero-Knowledge Proof Based Verifiable Machine Learning.* arXiv:2502.18535, 2025. https://arxiv.org/abs/2502.18535

<a id="r23"></a>**[R23]** Chainstack, *Solana ZK proofs: alt_bn128 and sol_poseidon in practice.* https://docs.chainstack.com/docs/solana-zk-proofs

Also used: snarkjs (Groth16, phase-2 ceremonies, Hermez Powers of Tau) https://github.com/iden3/snarkjs ·
circom / circomlib https://github.com/iden3/circom · EIP-196/197 (BN254 precompile encodings) ·
UCI *Optical Recognition of Handwritten Digits* dataset · Anchor https://www.anchor-lang.com ·
Codama https://github.com/codama-idl/codama · @solana/kit https://github.com/anza-xyz/kit.

[rapidsnark]: https://github.com/iden3/rapidsnark
