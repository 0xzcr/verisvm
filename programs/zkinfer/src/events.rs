use anchor_lang::prelude::*;

use crate::state::RejectReason;

#[event]
pub struct ProviderRegistered {
    pub provider: Pubkey,
    pub authority: Pubkey,
    pub bond_lamports: u64,
}

#[event]
pub struct CircuitRegistered {
    pub circuit: Pubkey,
    pub vk_hash: [u8; 32],
    pub num_public_inputs: u8,
}

#[event]
pub struct ModelRegistered {
    pub model: Pubkey,
    pub provider: Pubkey,
    pub model_id: [u8; 32],
    pub commitment: [u8; 32],
    pub price_lamports: u64,
}

#[event]
pub struct ModelStatusChanged {
    pub model: Pubkey,
    pub active: bool,
}

#[event]
pub struct RequestCreated {
    pub request: Pubkey,
    pub user: Pubkey,
    pub model: Pubkey,
    pub amount_lamports: u64,
    pub expires_slot: u64,
}

#[event]
pub struct ProofVerified {
    pub request: Pubkey,
    pub model: Pubkey,
    pub output_commitment: [u8; 32],
    pub output_label: u64,
    pub paid_lamports: u64,
}

#[event]
pub struct ProofRejected {
    pub request: Pubkey,
    pub model: Pubkey,
    pub reason: RejectReason,
    pub refunded_lamports: u64,
    pub slashed_lamports: u64,
}

#[event]
pub struct RequestExpired {
    pub request: Pubkey,
    pub refunded_lamports: u64,
}
