use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::ZkInferError,
    events::{ProofRejected, ProofVerified},
    groth16::{self, Groth16Error, VerifyingKey},
    state::{Circuit, InferenceRequest, Model, Provider, RejectReason, RequestStatus},
    utils::transfer_from_program_account,
};

#[derive(Accounts)]
pub struct ProviderSubmitProof<'info> {
    /// The provider's authority: signs, pays fees and receives the escrow on success.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [PROVIDER_SEED, authority.key().as_ref()],
        bump = provider.bump,
        has_one = authority
    )]
    pub provider: Box<Account<'info, Provider>>,
    #[account(has_one = provider, has_one = circuit)]
    pub model: Box<Account<'info, Model>>,
    pub circuit: Box<Account<'info, Circuit>>,
    #[account(
        mut,
        has_one = model,
        has_one = provider,
        has_one = user,
        constraint = request.status == RequestStatus::Pending @ ZkInferError::RequestNotPending
    )]
    pub request: Box<Account<'info, InferenceRequest>>,
    /// Receives the refund + slashed bond if the proof is rejected.
    #[account(mut)]
    pub user: SystemAccount<'info>,
}

/// Decide whether a submission proves the paid-for statement.
///
/// Order matters only for the reported reason: the commitments are compared first (cheap),
/// then the Groth16 pairing check binds every public input to the proof.
fn evaluate(
    circuit: &Circuit,
    model: &Model,
    request: &InferenceRequest,
    proof_a: &[u8; 64],
    proof_b: &[u8; 128],
    proof_c: &[u8; 64],
    public_inputs: &[[u8; 32]],
) -> core::result::Result<(), RejectReason> {
    if public_inputs.len() != circuit.num_public_inputs as usize || public_inputs.len() < MIN_PUBLIC_INPUTS {
        return Err(RejectReason::MalformedProof);
    }
    if public_inputs[PI_MODEL_COMMITMENT] != model.commitment {
        return Err(RejectReason::ModelCommitmentMismatch);
    }
    if public_inputs[PI_INPUT_COMMITMENT] != request.input_commitment {
        return Err(RejectReason::InputCommitmentMismatch);
    }
    let vk = VerifyingKey {
        alpha_g1: &circuit.vk_alpha_g1,
        beta_g2: &circuit.vk_beta_g2,
        gamma_g2: &circuit.vk_gamma_g2,
        delta_g2: &circuit.vk_delta_g2,
        ic: &circuit.vk_ic,
    };
    match groth16::verify(&vk, proof_a, proof_b, proof_c, public_inputs) {
        Ok(()) => Ok(()),
        Err(Groth16Error::ProofInvalid) => Err(RejectReason::InvalidProof),
        Err(_) => Err(RejectReason::MalformedProof),
    }
}

/// Interpret a public signal as a small integer label (u64::MAX if it doesn't fit).
fn label_from_signal(signal: &[u8; 32]) -> u64 {
    if signal[..24].iter().any(|b| *b != 0) {
        return NO_LABEL;
    }
    let mut word = [0u8; 8];
    word.copy_from_slice(&signal[24..]);
    u64::from_be_bytes(word)
}

/// Settle a request with a proof.
///
/// * valid   -> `Verified`: output recorded on-chain, escrow paid to the provider.
/// * invalid -> `Rejected`: escrow refunded to the user and `SLASH_BPS` of the price
///   slashed from the provider's bond to the user. The transaction still succeeds, so the
///   rejection (and the reason) is a permanent on-chain record.
pub fn handle_provider_submit_proof(
    ctx: Context<ProviderSubmitProof>,
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
    public_inputs: Vec<[u8; 32]>,
) -> Result<()> {
    let clock = Clock::get()?;
    require!(clock.slot <= ctx.accounts.request.expires_slot, ZkInferError::RequestExpired);

    let verdict = evaluate(
        &ctx.accounts.circuit,
        &ctx.accounts.model,
        &ctx.accounts.request,
        &proof_a,
        &proof_b,
        &proof_c,
        &public_inputs,
    );

    let amount = ctx.accounts.request.amount_lamports;
    let request_key = ctx.accounts.request.key();
    let model_key = ctx.accounts.model.key();

    match verdict {
        Ok(()) => {
            let output_commitment = public_inputs[PI_OUTPUT_COMMITMENT];
            let output_label =
                public_inputs.get(PI_OUTPUT_LABEL).map(label_from_signal).unwrap_or(NO_LABEL);

            transfer_from_program_account(
                &ctx.accounts.request.to_account_info(),
                &ctx.accounts.authority.to_account_info(),
                amount,
            )?;

            let request = &mut ctx.accounts.request;
            request.status = RequestStatus::Verified;
            request.output_commitment = output_commitment;
            request.output_label = output_label;
            request.resolved_slot = clock.slot;

            let provider = &mut ctx.accounts.provider;
            provider.verified_count = provider.verified_count.checked_add(1).ok_or(ZkInferError::MathOverflow)?;
            provider.total_earned_lamports =
                provider.total_earned_lamports.checked_add(amount).ok_or(ZkInferError::MathOverflow)?;

            emit!(ProofVerified {
                request: request_key,
                model: model_key,
                output_commitment,
                output_label,
                paid_lamports: amount,
            });
            msg!("zkInfer: proof VERIFIED, label {}, {} lamports released to provider", output_label, amount);
        }
        Err(reason) => {
            let slash_target = (amount as u128 * SLASH_BPS as u128 / 10_000) as u64;
            let slash = slash_target.min(ctx.accounts.provider.bond_lamports);

            transfer_from_program_account(
                &ctx.accounts.request.to_account_info(),
                &ctx.accounts.user.to_account_info(),
                amount,
            )?;
            transfer_from_program_account(
                &ctx.accounts.provider.to_account_info(),
                &ctx.accounts.user.to_account_info(),
                slash,
            )?;

            let request = &mut ctx.accounts.request;
            request.status = RequestStatus::Rejected;
            request.reject_reason = reason;
            request.slashed_lamports = slash;
            request.resolved_slot = clock.slot;

            let provider = &mut ctx.accounts.provider;
            provider.bond_lamports -= slash;
            provider.rejected_count = provider.rejected_count.checked_add(1).ok_or(ZkInferError::MathOverflow)?;
            provider.total_slashed_lamports =
                provider.total_slashed_lamports.checked_add(slash).ok_or(ZkInferError::MathOverflow)?;

            emit!(ProofRejected {
                request: request_key,
                model: model_key,
                reason,
                refunded_lamports: amount,
                slashed_lamports: slash,
            });
            msg!(
                "zkInfer: proof REJECTED ({:?}); refunded {} and slashed {} lamports to the user",
                reason,
                amount,
                slash
            );
        }
    }
    Ok(())
}
