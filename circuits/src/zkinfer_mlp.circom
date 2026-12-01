pragma circom 2.1.9;

/*
 * zkInfer — verifiable inference circuit for a quantized MLP.
 *
 * Statement proven (all arithmetic over the BN254 scalar field):
 *
 *   "I know weights W = (w1, b1, w2, b2), a salt s, an input x and a nonce n such that
 *        every weight in w1, w2 is an int8 (range-checked)
 *        modelCommitment  = PoseidonChain(TAG_MODEL,  pack8(w1 || w2) || b1 || b2 || s)
 *        inputCommitment  = PoseidonChain(TAG_INPUT,  x || n)
 *        logits           = w2 . ReLU(w1 . x + b1) + b2          (exact integer math)
 *        predictedLabel   = first argmax(logits)
 *        outputCommitment = PoseidonChain(TAG_OUTPUT, logits || predictedLabel)"
 *
 * The four commitments/labels are the ONLY public signals. Weights, salt, input and nonce
 * stay private, so the proof reveals neither the provider's model nor the user's data,
 * yet binds the output to (a) the exact registered weights and (b) the user's exact input.
 *
 * Public signal order (snarkjs puts main-component outputs first, in declaration order):
 *   [0] modelCommitment   checked on-chain against the model registry
 *   [1] inputCommitment   checked on-chain against the user's escrowed request
 *   [2] outputCommitment  recorded on-chain; client recomputes it from the returned logits
 *   [3] predictedLabel    recorded on-chain (human-readable result)
 */

include "../../node_modules/circomlib/circuits/poseidon.circom";
include "../../node_modules/circomlib/circuits/bitify.circom";

// Domain tags keep the three commitment types from ever colliding.
function TAG_MODEL()  { return 1; }
function TAG_INPUT()  { return 2; }
function TAG_OUTPUT() { return 3; }

/*
 * Chained Poseidon sponge over N field elements.
 *   state_0     = TAG
 *   state_{k+1} = Poseidon16(state_k, chunk_k[0..15])     (last chunk zero-padded)
 *   out         = state_last
 * Rate 15 per permutation is the most constraint-efficient width circomlib offers (t = 17).
 * Mirrored exactly by packages/core/src/commitments.ts (poseidon-lite).
 */
template PoseidonChain(N, TAG) {
    signal input in[N];
    signal output out;

    var RATE = 15;
    var NCHUNKS = (N + RATE - 1) \ RATE;
    component h[NCHUNKS];

    for (var c = 0; c < NCHUNKS; c++) {
        h[c] = Poseidon(16);
        if (c == 0) {
            h[c].inputs[0] <== TAG;
        } else {
            h[c].inputs[0] <== h[c - 1].out;
        }
        for (var j = 0; j < RATE; j++) {
            var idx = c * RATE + j;
            if (idx < N) {
                h[c].inputs[j + 1] <== in[idx];
            } else {
                h[c].inputs[j + 1] <== 0;
            }
        }
    }
    out <== h[NCHUNKS - 1].out;
}

/*
 * Packs N int8 weights into ceil(N/31) field elements (31 bytes = 248 bits each, little-endian),
 * after range-checking every weight to [-127, 128] via an 8-bit decomposition of (w + 127).
 * The range check makes the packing injective, so hashing the packed elements commits to the
 * weights exactly — at ~8 constraints per weight instead of ~40 for hashing each one directly.
 * Mirrored by packWeights() in packages/core/src/commitments.ts.
 */
template PackInt8(N) {
    signal input in[N];
    var P = (N + 30) \ 31;
    signal output out[P];

    component bits[N];
    for (var k = 0; k < N; k++) {
        bits[k] = Num2Bits(8);
        bits[k].in <== in[k] + 127;
    }
    for (var p = 0; p < P; p++) {
        var acc = 0;
        var base = 1;
        for (var k = 0; k < 31; k++) {
            var idx = p * 31 + k;
            if (idx < N) {
                acc += (in[idx] + 127) * base;
                base *= 256;
            }
        }
        out[p] <== acc;
    }
}

/*
 * out = max(in, 0) for a signed integer in (-2^(B-1), 2^(B-1)).
 * Num2Bits on (in + 2^(B-1)) range-checks the value; its top bit is 1 iff in >= 0.
 */
template SignedReLU(B) {
    signal input in;
    signal output out;

    component bits = Num2Bits(B);
    bits.in <== in + (1 << (B - 1));
    out <== in * bits.out[B - 1];
}

/*
 * Verifies a prover-supplied argmax hint `idx` over N signed values.
 *   - sel is the one-hot encoding of idx
 *   - maxVal = in[idx]
 *   - maxVal >  in[i] for i < idx   (strict: idx is the FIRST maximum, deterministic ties)
 *   - maxVal >= in[i] for i >= idx
 * Each comparison is a B-bit range check on the (non-negative) difference.
 */
template ArgMax(N, B) {
    signal input in[N];
    signal input idx;
    signal output maxVal;

    signal sel[N];
    var selSum = 0;
    var selIdx = 0;
    for (var i = 0; i < N; i++) {
        sel[i] <-- (idx == i) ? 1 : 0;
        sel[i] * (sel[i] - 1) === 0;
        selSum += sel[i];
        selIdx += i * sel[i];
    }
    selSum === 1;
    selIdx === idx;

    signal picked[N];
    var acc = 0;
    for (var i = 0; i < N; i++) {
        picked[i] <== sel[i] * in[i];
        acc += picked[i];
    }
    maxVal <== acc;

    component diff[N];
    for (var i = 0; i < N; i++) {
        var after = 0; // = 1 iff idx > i
        for (var j = i + 1; j < N; j++) {
            after += sel[j];
        }
        diff[i] = Num2Bits(B);
        diff[i].in <== maxVal - in[i] - after;
    }
}

/*
 * The full verifiable-inference statement for a 2-layer MLP: IN -> HID (ReLU) -> OUT.
 */
template ZkInferMLP(IN, HID, OUT) {
    // ----------------------------------------------------------- private witness
    signal input x[IN];            // user input (quantized features)
    signal input inputNonce;       // user-chosen blinding nonce
    signal input w1[HID][IN];      // provider weights (int8)
    signal input b1[HID];          // provider biases (accumulator scale)
    signal input w2[OUT][HID];
    signal input b2[OUT];
    signal input modelSalt;        // provider blinding salt
    signal input label;            // argmax hint, verified below

    // ------------------------------------------------------------ public signals
    signal output modelCommitment;
    signal output inputCommitment;
    signal output outputCommitment;
    signal output predictedLabel;

    // 1. Commit to the model:
    //      H(TAG_MODEL, pack8(w1 || w2) || b1 || b2 || salt)
    //    int8 weights are range-checked and packed 31 per field element; biases are hashed as-is.
    var NINT8 = HID * IN + OUT * HID;
    var NPACK = (NINT8 + 30) \ 31;
    component pack = PackInt8(NINT8);
    var k = 0;
    for (var i = 0; i < HID; i++) {
        for (var j = 0; j < IN; j++) {
            pack.in[k] <== w1[i][j];
            k++;
        }
    }
    for (var o = 0; o < OUT; o++) {
        for (var i = 0; i < HID; i++) {
            pack.in[k] <== w2[o][i];
            k++;
        }
    }

    component mc = PoseidonChain(NPACK + HID + OUT + 1, TAG_MODEL());
    for (var p = 0; p < NPACK; p++) {
        mc.in[p] <== pack.out[p];
    }
    for (var i = 0; i < HID; i++) {
        mc.in[NPACK + i] <== b1[i];
    }
    for (var o = 0; o < OUT; o++) {
        mc.in[NPACK + HID + o] <== b2[o];
    }
    mc.in[NPACK + HID + OUT] <== modelSalt;
    modelCommitment <== mc.out;

    // 2. Commit to the input: H(TAG_INPUT, x || nonce)
    component ic = PoseidonChain(IN + 1, TAG_INPUT());
    for (var j = 0; j < IN; j++) {
        ic.in[j] <== x[j];
    }
    ic.in[IN] <== inputNonce;
    inputCommitment <== ic.out;

    // 3. Hidden layer: h = ReLU(w1 . x + b1)
    signal p1[HID][IN];
    signal a1[HID];
    signal h[HID];
    component relu[HID];
    for (var i = 0; i < HID; i++) {
        var s = b1[i];
        for (var j = 0; j < IN; j++) {
            p1[i][j] <== w1[i][j] * x[j];
            s += p1[i][j];
        }
        a1[i] <== s;
        relu[i] = SignedReLU(32);
        relu[i].in <== a1[i];
        h[i] <== relu[i].out;
    }

    // 4. Output layer: logits = w2 . h + b2
    signal p2[OUT][HID];
    signal logits[OUT];
    for (var o = 0; o < OUT; o++) {
        var s = b2[o];
        for (var i = 0; i < HID; i++) {
            p2[o][i] <== w2[o][i] * h[i];
            s += p2[o][i];
        }
        logits[o] <== s;
    }

    // 5. Prediction: the label hint must be the first argmax of the logits
    component am = ArgMax(OUT, 40);
    for (var o = 0; o < OUT; o++) {
        am.in[o] <== logits[o];
    }
    am.idx <== label;
    predictedLabel <== label;

    // 6. Commit to the output: H(TAG_OUTPUT, logits || label)
    component oc = PoseidonChain(OUT + 1, TAG_OUTPUT());
    for (var o = 0; o < OUT; o++) {
        oc.in[o] <== logits[o];
    }
    oc.in[OUT] <== label;
    outputCommitment <== oc.out;
}
