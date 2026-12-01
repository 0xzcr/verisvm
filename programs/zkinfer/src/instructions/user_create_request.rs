use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::ZkInferError,
    events::RequestCreated,
    groth16::is_canonical_scalar,
    state::{InferenceRequest, Model, RejectReason, RequestStatus},
};

#[derive(Accounts)]
#[instruction(request_id: [u8; 16])]
pub struct UserCreateRequest<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(constraint = model.active @ ZkInferError::ModelInactive)]
    pub model: Box<Account<'info, Model>>,
    #[account(
        init,
        payer = user,
        space = 8 + InferenceRequest::INIT_SPACE,
        seeds = [REQUEST_SEED, user.key().as_ref(), request_id.as_ref()],
        bump
    )]
    pub request: Box<Account<'info, InferenceRequest>>,
    pub system_program: Program<'info, System>,
}

/// Pay for one inference into escrow. The user commits to their input up front
/// (Poseidon(features ‖ nonce)), so the provider can only get paid for a proof about it.
pub fn handle_user_create_request(
    ctx: Context<UserCreateRequest>,
    request_id: [u8; 16],
    input_commitment: [u8; 32],
    timeout_slots: u64,
) -> Result<()> {
    require!(is_canonical_scalar(&input_commitment), ZkInferError::NotAFieldElement);
    require!(
        (MIN_TIMEOUT_SLOTS..=MAX_TIMEOUT_SLOTS).contains(&timeout_slots),
        ZkInferError::InvalidTimeout
    );

    let price = ctx.accounts.model.price_lamports;
    let cpi = anchor_lang::system_program::Transfer {
        from: ctx.accounts.user.to_account_info(),
        to: ctx.accounts.request.to_account_info(),
    };
    anchor_lang::system_program::transfer(CpiContext::new(anchor_lang::system_program::ID, cpi), price)?;

    let slot = Clock::get()?.slot;
    let request = &mut ctx.accounts.request;
    request.user = ctx.accounts.user.key();
    request.provider = ctx.accounts.model.provider;
    request.model = ctx.accounts.model.key();
    request.request_id = request_id;
    request.input_commitment = input_commitment;
    request.output_commitment = [0u8; 32];
    request.output_label = NO_LABEL;
    request.amount_lamports = price;
    request.slashed_lamports = 0;
    request.created_slot = slot;
    request.expires_slot = slot.checked_add(timeout_slots).ok_or(ZkInferError::MathOverflow)?;
    request.resolved_slot = 0;
    request.status = RequestStatus::Pending;
    request.reject_reason = RejectReason::None;
    request.bump = ctx.bumps.request;

    emit!(RequestCreated {
        request: request.key(),
        user: request.user,
        model: request.model,
        amount_lamports: price,
        expires_slot: request.expires_slot,
    });
    msg!("zkInfer: request escrowed {} lamports, expires at slot {}", price, request.expires_slot);
    Ok(())
}
