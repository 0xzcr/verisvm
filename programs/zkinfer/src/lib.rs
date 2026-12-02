//! zkInfer — verifiable AI inference on Solana.
//!
//! * **Registry**: providers bind a model id to a Poseidon commitment of its weights
//!   (immutable) and point it at a Groth16 verifying key stored on-chain.
//! * **Escrow**: users pay per inference into a request PDA and commit to their input.
//! * **Verification**: the provider settles a request with a zero-knowledge proof that the
//!   committed model produced the output on the committed input. Valid proofs release the
//!   escrow; invalid ones refund the user and slash the provider's bond.
//!
//! Hot-path writes touch only per-request state (plus the provider's own accounts), so
//! settlements for different providers execute in parallel under Sealevel.

pub mod constants;
pub mod error;
pub mod events;
pub mod groth16;
pub mod instructions;
pub mod state;
pub mod utils;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("ZKiN3UvySY65opexw78BVbdHuJP9VyKxRtgvfxRKvQA");

#[program]
pub mod zkinfer {
    use super::*;

    /// Register as a provider and post a bond.
    pub fn provider_register(
        ctx: Context<ProviderRegister>,
        name: String,
        endpoint: String,
        bond_lamports: u64,
    ) -> Result<()> {
        instructions::provider_register::handle_provider_register(ctx, name, endpoint, bond_lamports)
    }

    /// Publish a Groth16 verifying key (content-addressed by its sha256).
    pub fn circuit_register(
        ctx: Context<CircuitRegister>,
        vk_hash: [u8; 32],
        name: String,
        vk_bytes: Vec<u8>,
    ) -> Result<()> {
        instructions::circuit_register::handle_circuit_register(ctx, vk_hash, name, vk_bytes)
    }

    /// Commit to a model's weights under an immutable model id.
    pub fn model_register(
        ctx: Context<ModelRegister>,
        model_id: [u8; 32],
        name: String,
        version: String,
        commitment: [u8; 32],
        metadata_hash: [u8; 32],
        price_lamports: u64,
    ) -> Result<()> {
        instructions::model_register::handle_model_register(
            ctx,
            model_id,
            name,
            version,
            commitment,
            metadata_hash,
            price_lamports,
        )
    }

    /// Pause or resume new requests for a model.
    pub fn model_set_active(ctx: Context<ModelSetActive>, active: bool) -> Result<()> {
        instructions::model_set_active::handle_model_set_active(ctx, active)
    }

    /// Escrow payment for one inference and commit to its input.
    pub fn user_create_request(
        ctx: Context<UserCreateRequest>,
        request_id: [u8; 16],
        input_commitment: [u8; 32],
        timeout_slots: u64,
    ) -> Result<()> {
        instructions::user_create_request::handle_user_create_request(ctx, request_id, input_commitment, timeout_slots)
    }

    /// Settle a request with a Groth16 proof (pays out or refunds + slashes).
    pub fn provider_submit_proof(
        ctx: Context<ProviderSubmitProof>,
        proof_a: [u8; 64],
        proof_b: [u8; 128],
        proof_c: [u8; 64],
        public_inputs: Vec<[u8; 32]>,
    ) -> Result<()> {
        instructions::provider_submit_proof::handle_provider_submit_proof(ctx, proof_a, proof_b, proof_c, public_inputs)
    }

    /// Refund a request whose proof never arrived (anyone may crank).
    pub fn public_refund_expired(ctx: Context<PublicRefundExpired>) -> Result<()> {
        instructions::public_refund_expired::handle_public_refund_expired(ctx)
    }

    /// Close a settled request and reclaim its rent.
    pub fn user_close_request(ctx: Context<UserCloseRequest>) -> Result<()> {
        instructions::user_close_request::handle_user_close_request(ctx)
    }
}
