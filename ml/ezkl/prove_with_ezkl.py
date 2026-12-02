#!/usr/bin/env python3
"""
Prove zkInfer's Model X (digits-pro) with EZKL — Halo2 + KZG, straight from ONNX.

This is the zkML toolchain the zkInfer design started from (South, Camuto et al., arXiv:2402.02675).
It proves the *same* int8 weights on the *same* input as the circom/Groth16 circuit, with EZKL's
`param_visibility="hashed"`: the weights stay private and only their Poseidon hash is a public
instance — the direct analogue of zkInfer's on-chain model commitment.

Why zkInfer settles Groth16 proofs on Solana instead: EZKL proofs verify off-chain, in browsers and on
EVM chains today, while Solana verification is on EZKL's roadmap (see ARCHITECTURE.md §4.4). This script
shows the interoperability path and gives real size/latency numbers for the comparison.

    pip install -r ml/ezkl/requirements.txt
    python ml/ezkl/prove_with_ezkl.py            # downloads the public KZG SRS
    python ml/ezkl/prove_with_ezkl.py --offline  # generates a local (insecure, dev-only) SRS instead
"""
from __future__ import annotations

import argparse
import asyncio
import inspect
import json
import os
import shutil
import sys
import time

import ezkl
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT = os.path.join(ROOT, "artifacts", "ezkl")


def path(name: str) -> str:
    return os.path.join(OUT, name)


def build_onnx(model: dict) -> str:
    """The quantized MLP as an ONNX graph: logits = (ReLU(x·W1ᵀ + b1))·W2ᵀ + b2, exact integers as floats."""
    w = model["weights"]
    inits = [
        numpy_helper.from_array(np.array(w["w1"], dtype=np.float32).T, "W1"),
        numpy_helper.from_array(np.array(w["b1"], dtype=np.float32), "B1"),
        numpy_helper.from_array(np.array(w["w2"], dtype=np.float32).T, "W2"),
        numpy_helper.from_array(np.array(w["b2"], dtype=np.float32), "B2"),
    ]
    nodes = [
        helper.make_node("MatMul", ["x", "W1"], ["a1"]),
        helper.make_node("Add", ["a1", "B1"], ["z1"]),
        helper.make_node("Relu", ["z1"], ["h"]),
        helper.make_node("MatMul", ["h", "W2"], ["a2"]),
        helper.make_node("Add", ["a2", "B2"], ["logits"]),
    ]
    graph = helper.make_graph(
        nodes,
        "zkinfer_mlp",
        [helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, 64])],
        [helper.make_tensor_value_info("logits", TensorProto.FLOAT, [1, 10])],
        inits,
    )
    m = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    m.ir_version = 8
    onnx.checker.check_model(m)
    out = path("digits_pro.onnx")
    onnx.save(m, out)
    return out


def int_forward(model: dict, x: list[int]) -> list[int]:
    w = model["weights"]
    h = [max(sum(a * b for a, b in zip(row, x)) + b, 0) for row, b in zip(w["w1"], w["b1"])]
    return [sum(a * b for a, b in zip(row, h)) + b for row, b in zip(w["w2"], w["b2"])]


def call(fn, *args, **kwargs):
    """Run an EZKL binding inside an event loop (some, e.g. get_srs, return awaitables)."""
    async def runner():
        res = fn(*args, **kwargs)
        return await res if inspect.isawaitable(res) else res
    return asyncio.run(runner())


def timed(label: str, fn, *args, **kwargs):
    t0 = time.perf_counter()
    res = call(fn, *args, **kwargs)
    dt = time.perf_counter() - t0
    print(f"  {label:<22} {dt * 1000:9.0f} ms")
    return res, dt


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--offline", action="store_true", help="generate a local dev SRS instead of downloading")
    ap.add_argument("--sample", type=int, default=0, help="index into artifacts/samples.json")
    ap.add_argument("--keep-keys", action="store_true", help="keep the (large) proving key and SRS afterwards")
    args = ap.parse_args()
    os.makedirs(OUT, exist_ok=True)

    model = json.load(open(os.path.join(ROOT, "artifacts", "models", "digits-pro.json")))
    sample = json.load(open(os.path.join(ROOT, "artifacts", "samples.json")))["samples"][args.sample]
    x = sample["features"]
    onnx_path = build_onnx(model)
    json.dump({"input_data": [[float(v) for v in x]]}, open(path("input.json"), "w"))

    # Scale 0: inputs and weights are already integers, so EZKL computes the exact integer network.
    run_args = ezkl.PyRunArgs()
    run_args.input_visibility = "public"
    run_args.output_visibility = "public"
    run_args.param_visibility = "hashed"  # weights private, Poseidon(weights) public — cf. zkInfer's commitment
    run_args.input_scale = 0
    run_args.param_scale = 0

    print(f"EZKL {getattr(ezkl, '__version__', '')} · Model X ({model['name']} v{model['version']}) · sample label {sample['label']}")
    assert call(ezkl.gen_settings, onnx_path, path("settings.json"), py_run_args=run_args)
    timed("calibrate", ezkl.calibrate_settings, path("input.json"), onnx_path, path("settings.json"), "resources", scales=[0])
    settings = json.load(open(path("settings.json")))
    logrows = settings["run_args"]["logrows"]
    timed("compile", ezkl.compile_circuit, onnx_path, path("model.compiled"), path("settings.json"))

    srs = path(f"kzg{logrows}.srs")
    if not os.path.exists(srs):
        if args.offline:
            timed("gen_srs (dev only)", ezkl.gen_srs, srs, logrows)
        else:
            try:
                timed("get_srs (public)", ezkl.get_srs, path("settings.json"), logrows, srs)
            except Exception as e:  # pragma: no cover - network fallback
                print(f"  SRS download failed ({e}); generating a local dev SRS")
                timed("gen_srs (dev only)", ezkl.gen_srs, srs, logrows)

    timed("setup (keys)", ezkl.setup, path("model.compiled"), path("vk.key"), path("pk.key"), srs)
    witness, _ = timed("witness", ezkl.gen_witness, path("input.json"), path("model.compiled"), path("witness.json"), path("vk.key"), srs)
    _, prove_s = timed("prove", ezkl.prove, path("witness.json"), path("model.compiled"), path("pk.key"), path("proof.json"), srs)
    ok, verify_s = timed("verify", ezkl.verify, path("proof.json"), path("settings.json"), path("vk.key"), srs)
    if not ok:
        print("EZKL proof did NOT verify")
        return 1

    w = json.load(open(path("witness.json")))
    ezkl_logits = [ezkl.felt_to_int(f) for f in w["outputs"][0]]
    pk_mb = os.path.getsize(path("pk.key")) / 1e6
    ours = int_forward(model, x)
    proof = json.load(open(path("proof.json")))
    proof_bytes = len(proof.get("proof", "")) // 2 if isinstance(proof.get("proof"), str) else len(json.dumps(proof["proof"]))
    params_hash = w.get("processed_params", {}).get("poseidon_hash")

    print(f"""
  constraints            2^{logrows} rows (Halo2)
  proof size             {proof_bytes:,} bytes   (Groth16 in zkInfer: 256 bytes)
  proving key            {pk_mb:.1f} MB   (zkInfer Groth16: ~26 MB)
  logits (EZKL)          {ezkl_logits}
  logits (zkInfer ref)   {ours}
  same computation       {'yes' if ezkl_logits == ours else 'NO'}  (predicted label {int(np.argmax(ours))})
  hashed params          {params_hash[0] if isinstance(params_hash, list) and params_hash else params_hash}
  verified               {ok} in {verify_s * 1000:.0f} ms (off-chain); proving took {prove_s:.2f} s
  artifacts              {os.path.relpath(OUT, ROOT)}/""")
    if not args.keep_keys:
        # The Halo2 proving key and SRS are large; they are regenerated on the next run.
        for f in ("pk.key", os.path.basename(srs)):
            try:
                os.remove(path(f))
            except FileNotFoundError:
                pass
        print("  (removed pk.key and the SRS to save disk; pass --keep-keys to keep them)")
    return 0 if ezkl_logits == ours else 1


if __name__ == "__main__":
    sys.exit(main())
