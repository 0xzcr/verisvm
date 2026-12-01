# Presenting zkInfer: a 10-minute demo script

**Before you start**

```bash
npm run dev            # fresh localnet; opens http://localhost:5173
```

- Use a wide window (≥ 1440 px) so the three columns sit side by side. For bright rooms or projectors,
  switch to the light theme (sun icon, top right).
- Check that the status pills show **Solana localnet**, **Gateway** and **Provers 2/2** in green.
- Optional second tab: **Solana ledger**, to show raw on-chain records at the end.

---

## 1. The problem (1 min). Point at nothing yet.

> "When you pay for GPT-class model X through an API, how do you know you got model X? You don't. You get
> text back and an invoice. Providers have every incentive to quietly serve a cheaper, smaller or quantized
> model, and researchers have measured it happening: in one study, 11 of 31 commercial endpoints didn't
> match the weights they claimed to serve."

> "zkInfer replaces 'trust me' with a proof. The provider commits to its model on Solana, and every answer
> comes with a zero-knowledge proof that *that exact model* produced it. Solana checks the proof before
> the provider gets paid."

## 2. Three roles on one screen (30 s)

Point left to right:

- **Your app (customer):** pays for a specific model and verifies every answer itself.
- **Protocol trace:** what happens to one request across customer, provider and Solana, including what
  the provider would normally hide.
- **Provider console:** the AI company: its models, its on-chain reputation and bond, and a switch that
  lets us make it cheat.

## 3. Register the models (1 min) → scenario **1**

Click **Register Model X & Y**.

> "The provider publishes a Poseidon hash of each model's weights. The weights themselves stay secret: the
> hash is salted, so you can't recover them. The commitment is immutable. New weights mean a new model id."

Point at the commitments (`0x0216…` for Digits Pro, `0x2d95…` for Digits Lite) in both panels, and at the
"card hash ✓ on-chain" tag in the customer panel.

## 4. Honest inference (2 min) → scenario **2**

Click **Honest inference** (or draw a digit and press **Pay 0.02 SOL & run verified inference**). Walk down
the trace as it lights up:

1. **Commit to your input:** "My input never goes on-chain, only a blinded hash of it."
2. **Escrow:** "0.02 SOL is locked in an escrow account bound to that hash."
3. **Run the model → generate the proof:** "about one second: 31 thousand constraints, a 256-byte proof."
4. **Verify on Solana:** "the program checks the proof with native elliptic-curve pairings, about
   104 thousand compute units." Click the transaction link to open Solana Explorer.
5. **Settle:** "only now does the provider get paid."
6. **Verify in your browser:** "and my own app re-checks everything, using the verifying key it read from
   the chain, not from the provider. 5 of 5."

Point at **Verified: Digits Pro provably answered "7"** and at the provider's **Verified 1 / Earned 0.02**.

## 5. Make the provider cheat (3 min)

### Scenario **3**: model substitution (the headline)

> "Now the provider gets greedy. It bills you for the premium model and secretly runs the cheap one."

Click **Attack: model substitution**.

> "Look at the answer: probably still a 7. These two models agree on 91% of inputs, so you could never
> catch this by looking at outputs. But the proof is honest about *which* weights ran, and their hash isn't
> the one registered for Digits Pro."

Point at:
- **Cheating caught** banner: `ModelCommitmentMismatch`.
- The trace's provider step marked *hidden from you*: "Secretly ran Digits Lite".
- Your checklist: "the proof identifies **Digits Lite** as the model that actually ran."
- Settlement: refund **+ 0.04 SOL slashed** from the provider's bond. "Cheating costs twice what it tried
  to earn."

### Scenario **4**: forged commitment

> "OK, so the provider pastes Model X's hash into the proof." Click it. "The math says no: the pairing check
> fails. Public inputs are welded to the proof."

### Scenario **5**: tampered output

> "Or it runs the right model and lies about the answer." Click it. The answer shows a different digit, but
> the proof rejects it, and your browser sees the returned answer doesn't hash to the proven output.

### Scenario **6**: replayed proof

> "Or it skips the work and replays an old valid proof." Click it. "That proof is about someone else's
> input. My nonce makes every request unique: `InputCommitmentMismatch`."

Point at the provider console: **Rejected 4**, bond shrinking, **Slashed 0.16**.

## 6. Show it's real (1 min) → **Solana ledger** tab

> "None of this is UI theatre. Here are the actual Solana transactions: every proof submission, its
> verdict, and the compute it used, read straight from the RPC." Expand a rejected transaction to show the
> program's own log line.

## 7. Scale and what's next (1 min) → **How it works** tab

- The proof is 256 bytes and on-chain verification is about 104k compute units, **constant** no matter
  how big the model gets.
- Provers are stateless, so you add machines to add throughput (2 laptop provers ≈ 64 verified
  inferences per minute).
- Roadmap: aggregate many proofs into one on-chain check, GPU provers, and, for LLMs, hybrid TEE
  attestation plus ZK spot-checks under the same on-chain interface.

---

## Q&A cheat sheet

| Question | Answer |
|---|---|
| *Can't the provider just fake a proof?* | Only by breaking Groth16 / BN254 (and Poseidon). Forging or editing a proof fails the pairing check; that's scenario 4. |
| *Does the proof show the answer is correct?* | It proves *which model* computed the answer, not that the model is right. Pair it with verifiable benchmark evaluations under the same commitment. |
| *Do you reveal the model?* | No. Weights are private witnesses; only a salted hash is public. Inputs are hidden too, behind a nonce. |
| *Why Solana?* | Native BN254 pairing syscalls (~104k CU per proof), cheap fees, sub-second blocks, and parallel execution: each request is its own account. |
| *Why not EZKL?* | EZKL (Halo2) is great for authoring, but its verifier isn't available on Solana yet. Groth16 verifies natively today. EZKL proofs can be wrapped into Groth16 later (ARCHITECTURE.md §4.4). |
| *What does a proof cost?* | About 1 s of CPU on a laptop (much less on GPU provers) plus a ~104k CU transaction. |
| *LLMs?* | Full ZK for LLMs is minutes per inference today (zkLLM, DeepProve). The path is commitments plus TEEs plus sampled ZK proofs, behind the same registry and escrow. See ARCHITECTURE.md §9. |
| *What if the provider never answers?* | Anyone can call `public_refund_expired` after the timeout; the escrow returns to you. |
| *Trusted setup?* | Phase 1 is the public Hermez ceremony (54 contributors). Phase 2 here is single-party; production needs a multi-party ceremony. |

**Reset between audiences:** Ctrl+C and `npm run dev` again (fresh ledger). To keep state, use
`npm run dev -- --keep-ledger`.
