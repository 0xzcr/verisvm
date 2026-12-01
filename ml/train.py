#!/usr/bin/env python3
"""
Train, quantize and export the two demo models used by zkInfer.

  Model X  "digits-pro"   the premium model a customer pays for
  Model Y  "digits-lite"  a cheaper, under-trained model with the *same architecture*

Both models share one architecture (64 -> HIDDEN -> 10 MLP, ReLU), so they are
proven by the same ZK circuit. Only the Poseidon commitment to their weights
tells them apart, which is exactly the property the on-chain verifier enforces.

Quantization is symmetric per-layer int8, and the integer pipeline below is the
bit-exact specification of what the circuit (circuits/src/zkinfer_mlp.circom)
and the TypeScript reference (packages/core/src/mlp.ts) compute:

    a1     = W1q . x + b1q            x in [0, 16] (UCI optdigits 4x4 block counts)
    h      = max(a1, 0)
    logits = W2q . h + b2q
    label  = first index of max(logits)

Outputs (relative to the repo root):
    artifacts/models/<id>.json   provider-private model file (weights + salt)
    artifacts/samples.json       public sample digits for the demo UI
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import urllib.request
import warnings
from datetime import datetime, timezone

import numpy as np
from sklearn.exceptions import ConvergenceWarning
from sklearn.neural_network import MLPClassifier

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA_DIR = os.path.join(ROOT, "ml", "data")
MODELS_DIR = os.path.join(ROOT, "artifacts", "models")
SAMPLES_PATH = os.path.join(ROOT, "artifacts", "samples.json")

UCI_BASE = "https://archive.ics.uci.edu/ml/machine-learning-databases/optdigits"

# Circuit range checks (see zkinfer_mlp.circom). Exported models must stay well inside them.
RELU_BITS = 32       # pre-activations must lie in (-2^31, 2^31)
ARGMAX_BITS = 40     # logit differences must lie in [0, 2^40)
INT8_MAX = 127


# --------------------------------------------------------------------------- data
def _download(name: str) -> str:
    os.makedirs(DATA_DIR, exist_ok=True)
    path = os.path.join(DATA_DIR, name)
    if not os.path.exists(path):
        url = f"{UCI_BASE}/{name}"
        print(f"  downloading {url}")
        with urllib.request.urlopen(url, timeout=30) as r, open(path, "wb") as f:
            f.write(r.read())
    return path


def load_dataset() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, str]:
    """UCI 'Optical Recognition of Handwritten Digits' (3,823 train / 1,797 test).

    Falls back to scikit-learn's bundled copy of the test split when offline.
    """
    try:
        tra = np.loadtxt(_download("optdigits.tra"), delimiter=",", dtype=np.int64)
        tes = np.loadtxt(_download("optdigits.tes"), delimiter=",", dtype=np.int64)
        return tra[:, :64], tra[:, 64], tes[:, :64], tes[:, 64], "UCI optdigits (train 3823 / test 1797)"
    except Exception as e:  # pragma: no cover - offline fallback
        print(f"  UCI download failed ({e}); falling back to sklearn.datasets.load_digits")
        from sklearn.datasets import load_digits

        d = load_digits()
        X, y = d.data.astype(np.int64), d.target.astype(np.int64)
        rng = np.random.default_rng(0)
        idx = rng.permutation(len(X))
        cut = int(0.8 * len(X))
        return X[idx[:cut]], y[idx[:cut]], X[idx[cut:]], y[idx[cut:]], "sklearn load_digits (80/20 split)"


def shift_augment(X: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Add 1-pixel shifted copies so hand-drawn, slightly off-centre digits still classify."""
    imgs = X.reshape(-1, 8, 8)
    out_x, out_y = [X], [y]
    for dy, dx in [(-1, 0), (1, 0), (0, -1), (0, 1)]:
        shifted = np.zeros_like(imgs)
        ys = slice(max(dy, 0), 8 + min(dy, 0))
        yd = slice(max(-dy, 0), 8 + min(-dy, 0))
        xs = slice(max(dx, 0), 8 + min(dx, 0))
        xd = slice(max(-dx, 0), 8 + min(-dx, 0))
        shifted[:, ys, xs] = imgs[:, yd, xd]
        out_x.append(shifted.reshape(-1, 64))
        out_y.append(y)
    return np.concatenate(out_x), np.concatenate(out_y)


# ------------------------------------------------------------------ quantization
def quantize(clf: MLPClassifier) -> dict:
    """Symmetric per-layer int8 quantization with integer biases at accumulator scale."""
    w1 = clf.coefs_[0].T          # (H, 64)
    b1 = clf.intercepts_[0]       # (H,)
    w2 = clf.coefs_[1].T          # (10, H)
    b2 = clf.intercepts_[1]       # (10,)

    s_x = 1.0 / 16.0              # the net was trained on x/16, the circuit sees raw counts 0..16
    s_w1 = float(np.abs(w1).max()) / INT8_MAX
    s_w2 = float(np.abs(w2).max()) / INT8_MAX
    s_h = s_x * s_w1              # scale of the integer hidden activations
    s_out = s_h * s_w2            # scale of the integer logits

    w1q = np.clip(np.round(w1 / s_w1), -INT8_MAX, INT8_MAX).astype(np.int64)
    w2q = np.clip(np.round(w2 / s_w2), -INT8_MAX, INT8_MAX).astype(np.int64)
    b1q = np.round(b1 / s_h).astype(np.int64)
    b2q = np.round(b2 / s_out).astype(np.int64)
    return {
        "w1": w1q, "b1": b1q, "w2": w2q, "b2": b2q,
        "scales": {"input": s_x, "w1": s_w1, "w2": s_w2, "hidden": s_h, "logit": s_out},
    }


def int_forward(q: dict, X: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Bit-exact integer inference (the specification the circuit enforces)."""
    a1 = X.astype(np.int64) @ q["w1"].T + q["b1"]
    h = np.maximum(a1, 0)
    logits = h @ q["w2"].T + q["b2"]
    label = np.argmax(logits, axis=1)   # numpy argmax returns the first maximum, like the circuit
    return a1, logits, label


def check_circuit_bounds(q: dict, name: str) -> None:
    """Worst-case magnitudes over the whole input domain x in [0,16]^64 must fit the range checks."""
    w1, b1, w2, b2 = q["w1"], q["b1"], q["w2"], q["b2"]
    a1_max = (np.clip(w1, 0, None).sum(1) * 16 + b1).max()
    a1_min = (np.clip(w1, None, 0).sum(1) * 16 + b1).min()
    bound_a1 = max(abs(int(a1_max)), abs(int(a1_min)))
    h_max = max(int(a1_max), 0)
    bound_logit = int((np.abs(w2).sum(1) * h_max + np.abs(b2)).max())
    assert bound_a1 < 2 ** (RELU_BITS - 1), f"{name}: |a1| bound {bound_a1} exceeds ReLU range"
    assert 2 * bound_logit < 2 ** ARGMAX_BITS, f"{name}: logit bound {bound_logit} exceeds ArgMax range"
    print(f"  {name}: worst-case |a1| < 2^{bound_a1.bit_length()}, |logit| < 2^{bound_logit.bit_length()} (circuit ok)")


# ------------------------------------------------------------------------- train
def train(X: np.ndarray, y: np.ndarray, hidden: int, max_iter: int, seed: int,
          lr: float = 1e-3, alpha: float = 1e-4, batch_size: int = 64) -> MLPClassifier:
    clf = MLPClassifier(
        hidden_layer_sizes=(hidden,),
        activation="relu",
        solver="adam",
        alpha=alpha,
        batch_size=batch_size,
        learning_rate_init=lr,
        max_iter=max_iter,
        random_state=seed,
    )
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", ConvergenceWarning)
        clf.fit(X / 16.0, y)
    return clf


def field_salt() -> str:
    """Random 248-bit salt (< BN254 scalar field) that hides the weights inside the commitment."""
    return str(int.from_bytes(secrets.token_bytes(31), "big"))


def export_model(path: str, meta: dict, q: dict, float_acc: float, int_acc: float, n_train: int, n_test: int,
                 dataset: str, hidden: int) -> None:
    doc = {
        "id": meta["id"],
        "name": meta["name"],
        "version": meta["version"],
        "tier": meta["tier"],
        "description": meta["description"],
        "arch": {"type": "mlp", "input": 64, "hidden": hidden, "output": 10, "activation": "relu"},
        "quantization": {"scheme": "int8-symmetric-per-layer", "scales": q["scales"]},
        "metrics": {
            "dataset": dataset,
            "trainSamples": int(n_train),
            "testSamples": int(n_test),
            "testAccuracyFloat": round(float(float_acc), 4),
            "testAccuracyInt": round(float(int_acc), 4),
            "parameters": int(q["w1"].size + q["b1"].size + q["w2"].size + q["b2"].size),
        },
        "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        # ---- provider-private material (never leaves the provider in production) ----
        "salt": field_salt(),
        "weights": {
            "w1": q["w1"].tolist(),
            "b1": q["b1"].tolist(),
            "w2": q["w2"].tolist(),
            "b2": q["b2"].tolist(),
        },
    }
    with open(path, "w") as f:
        json.dump(doc, f, indent=1)
    print(f"  wrote {os.path.relpath(path, ROOT)}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--hidden", type=int, default=32, help="hidden units (must match circuits/src/main.circom)")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--augment", action="store_true", help="add 1-pixel shifted copies to Model X's training set")
    args = ap.parse_args()

    print("Loading dataset ...")
    Xtr, ytr, Xte, yte, dataset = load_dataset()
    print(f"  {dataset}")

    os.makedirs(MODELS_DIR, exist_ok=True)

    # ---- Model X: premium (full training set, trained to convergence)
    print("Training Model X (digits-pro) ...")
    Xa, ya = shift_augment(Xtr, ytr) if args.augment else (Xtr, ytr)
    clf_x = train(Xa, ya, args.hidden, max_iter=300, seed=args.seed)
    qx = quantize(clf_x)
    fx = (clf_x.predict(Xte / 16.0) == yte).mean()
    _, _, lx = int_forward(qx, Xte)
    ix = (lx == yte).mean()
    print(f"  float acc {fx:.4f}  int8 acc {ix:.4f}")
    check_circuit_bounds(qx, "Model X")

    # ---- Model Y: the cheap substitute (same architecture, 6% of the data, a handful of epochs)
    print("Training Model Y (digits-lite) ...")
    rng = np.random.default_rng(args.seed)
    sub = rng.choice(len(Xtr), size=int(0.06 * len(Xtr)), replace=False)
    clf_y = train(Xtr[sub], ytr[sub], args.hidden, max_iter=30, seed=args.seed + 1,
                  lr=2e-3, alpha=1e-3, batch_size=32)
    qy = quantize(clf_y)
    fy = (clf_y.predict(Xte / 16.0) == yte).mean()
    _, _, ly = int_forward(qy, Xte)
    iy = (ly == yte).mean()
    print(f"  float acc {fy:.4f}  int8 acc {iy:.4f}")
    check_circuit_bounds(qy, "Model Y")
    agree = (lx == ly).mean()
    print(f"  X and Y agree on {agree:.1%} of test digits (output-only auditing can't tell them apart)")

    export_model(
        os.path.join(MODELS_DIR, "digits-pro.json"),
        {
            "id": "digits-pro",
            "name": "Digits Pro",
            "version": "2.1.0",
            "tier": "premium",
            "description": "Premium handwritten-digit classifier: full UCI training set, trained to convergence.",
        },
        qx, fx, ix, len(Xa), len(Xte), dataset, args.hidden,
    )
    export_model(
        os.path.join(MODELS_DIR, "digits-lite.json"),
        {
            "id": "digits-lite",
            "name": "Digits Lite",
            "version": "0.9.0",
            "tier": "budget",
            "description": "Cheap legacy checkpoint: 6% of the data, 30 epochs. Same architecture as Digits Pro.",
        },
        qy, fy, iy, len(sub), len(Xte), dataset, args.hidden,
    )

    # ---- Public sample digits for the UI: 3 per class that Model X classifies correctly.
    samples = []
    for digit in range(10):
        idx = [i for i in np.where(yte == digit)[0] if lx[i] == digit][:3]
        for i in idx:
            samples.append({"label": int(digit), "features": Xte[i].astype(int).tolist(),
                            "liteAgrees": bool(ly[i] == digit)})
    with open(SAMPLES_PATH, "w") as f:
        json.dump({"source": dataset, "samples": samples}, f)
    print(f"  wrote {os.path.relpath(SAMPLES_PATH, ROOT)} ({len(samples)} samples)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
