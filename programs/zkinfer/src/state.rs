use anchor_lang::prelude::*;

use crate::constants::*;

/// A provider selling verifiable inference. PDA: ["provider", authority].
///
/// Lamports above rent-exemption are the provider's bond; a rejected proof slashes it.
#[account]
#[derive(InitSpace)]
pub struct Provider {
    pub authority: Pubkey,
    pub bond_lamports: u64,
    pub verified_count: u64,
    pub rejected_count: u64,
    pub total_earned_lamports: u64,
    pub total_slashed_lamports: u64,
    pub registered_at: i64,
    pub models_registered: u32,
    pub bump: u8,
    #[max_len(MAX_NAME_LEN)]
    pub name: String,
    #[max_len(MAX_ENDPOINT_LEN)]
    pub endpoint: String,
}

/// A Groth16 verifying key for one circuit (one model architecture).
/// PDA: ["circuit", vk_hash] — content-addressed, so anyone can check which key a model uses.
#[account]
#[derive(InitSpace)]
pub struct Circuit {
    /// sha256(alpha ‖ beta ‖ gamma ‖ delta ‖ ic₀ ‖ … ‖ icₙ)
    pub vk_hash: [u8; 32],
    pub authority: Pubkey,
    pub registered_at: i64,
    pub num_public_inputs: u8,
    pub bump: u8,
    pub vk_alpha_g1: [u8; 64],
    pub vk_beta_g2: [u8; 128],
    pub vk_gamma_g2: [u8; 128],
    pub vk_delta_g2: [u8; 128],
    #[max_len(MAX_NAME_LEN)]
    pub name: String,
    #[max_len(MAX_VK_IC_LEN)]
    pub vk_ic: Vec<[u8; 64]>,
}

/// A registered model: an immutable binding of (provider, model_id) to a weight commitment.
/// PDA: ["model", provider, model_id]. New weights require a new model id.
#[account]
#[derive(InitSpace)]
pub struct Model {
    pub provider: Pubkey,
    pub authority: Pubkey,
    pub circuit: Pubkey,
    pub model_id: [u8; 32],
    /// Poseidon commitment to the quantized weights + salt (a BN254 scalar, big-endian).
    pub commitment: [u8; 32],
    /// sha256 of the public model card (name, architecture, metrics, commitment).
    pub metadata_hash: [u8; 32],
    pub price_lamports: u64,
    pub registered_at: i64,
    pub registered_slot: u64,
    pub active: bool,
    pub bump: u8,
    #[max_len(MAX_NAME_LEN)]
    pub name: String,
    #[max_len(MAX_VERSION_LEN)]
    pub version: String,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum RequestStatus {
    /// Escrow funded, waiting for the provider's proof.
    Pending,
    /// Proof verified on-chain; escrow paid to the provider.
    Verified,
    /// Provider submitted an invalid proof; escrow refunded and bond slashed.
    Rejected,
    /// No proof before the deadline; escrow refunded.
    Expired,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum RejectReason {
    None,
    /// The proof is for a different model than the one the user paid for.
    ModelCommitmentMismatch,
    /// The proof is about a different input than the one the user escrowed.
    InputCommitmentMismatch,
    /// The Groth16 pairing check failed (forged/tampered proof or public inputs).
    InvalidProof,
    /// Malformed proof bytes or public inputs.
    MalformedProof,
}

/// One paid inference request (escrow + verification record).
/// PDA: ["request", user, request_id]. Fixed-size fields only, so offsets are stable for
/// `getProgramAccounts` filters (user @ 8, provider @ 40, model @ 72).
#[account]
#[derive(InitSpace)]
pub struct InferenceRequest {
    pub user: Pubkey,
    pub provider: Pubkey,
    pub model: Pubkey,
    pub request_id: [u8; 16],
    /// Poseidon(features ‖ nonce) chosen by the user; the proof must match it.
    pub input_commitment: [u8; 32],
    /// Filled on verification: Poseidon(logits ‖ label) from the proof.
    pub output_commitment: [u8; 32],
    /// Filled on verification: public signal #3 (the predicted class), or NO_LABEL.
    pub output_label: u64,
    pub amount_lamports: u64,
    pub slashed_lamports: u64,
    pub created_slot: u64,
    pub expires_slot: u64,
    pub resolved_slot: u64,
    pub status: RequestStatus,
    pub reject_reason: RejectReason,
    pub bump: u8,
}
