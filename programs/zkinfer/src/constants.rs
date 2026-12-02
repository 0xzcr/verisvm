use anchor_lang::prelude::*;

#[constant]
pub const PROVIDER_SEED: &[u8] = b"provider";
#[constant]
pub const CIRCUIT_SEED: &[u8] = b"circuit";
#[constant]
pub const MODEL_SEED: &[u8] = b"model";
#[constant]
pub const REQUEST_SEED: &[u8] = b"request";

/// Upper bound on public signals per circuit (sizes the verifying-key account).
pub const MAX_PUBLIC_INPUTS: usize = 8;
/// IC points in a verifying key = public inputs + 1.
pub const MAX_VK_IC_LEN: usize = MAX_PUBLIC_INPUTS + 1;
/// Every circuit must expose at least [model commitment, input commitment, output commitment].
pub const MIN_PUBLIC_INPUTS: usize = 3;

/// Public-signal layout every zkInfer circuit follows.
pub const PI_MODEL_COMMITMENT: usize = 0;
pub const PI_INPUT_COMMITMENT: usize = 1;
pub const PI_OUTPUT_COMMITMENT: usize = 2;
/// Optional human-readable output summary (the predicted class for classifiers).
pub const PI_OUTPUT_LABEL: usize = 3;

pub const MAX_NAME_LEN: usize = 32;
pub const MAX_VERSION_LEN: usize = 16;
pub const MAX_ENDPOINT_LEN: usize = 96;

/// Serialized Groth16 verifying key: alpha (G1) + beta, gamma, delta (G2) + IC (G1 each).
pub const VK_FIXED_LEN: usize = 64 + 128 * 3;
pub const G1_LEN: usize = 64;

pub const MIN_TIMEOUT_SLOTS: u64 = 10;
pub const MAX_TIMEOUT_SLOTS: u64 = 216_000; // ~1 day at 400 ms slots

/// Providers must post a bond before they can sell inference.
#[constant]
pub const MIN_PROVIDER_BOND_LAMPORTS: u64 = 100_000_000; // 0.1 SOL

/// A rejected proof forfeits this multiple of the request price from the provider's bond (bps).
#[constant]
pub const SLASH_BPS: u64 = 20_000; // 2x

/// Sentinel stored in `output_label` when a circuit exposes no label signal.
pub const NO_LABEL: u64 = u64::MAX;
