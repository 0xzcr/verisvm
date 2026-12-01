pragma circom 2.1.9;

include "./zkinfer_mlp.circom";

// 64 inputs (8x8 UCI optdigits features) -> 32 hidden (ReLU) -> 10 classes.
// Must match the architecture exported by ml/train.py (--hidden).
component main = ZkInferMLP(64, 32, 10);
