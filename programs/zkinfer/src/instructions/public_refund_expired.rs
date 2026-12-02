use anchor_lang::prelude::*;

use crate::{
    error::ZkInferError,
    events::RequestExpired,
    state::{InferenceRequest, RequestStatus},
    utils::transfer_from_program_account,
};

#[derive(Accounts)]
pub struct PublicRefundExpired<'info> {
    /// Anyone may crank an expired request; the escrow always goes back to the user.
    pub caller: Signer<'info>,
    #[account(
        mut,
        has_one = user,
        constraint = request.status == RequestStatus::Pending @ ZkInferError::RequestNotPending
    )]
    pub request: Account<'info, InferenceRequest>,
    #[account(mut)]
    pub user: SystemAccount<'info>,
}

/// Refund a request whose provider never delivered a proof in time (liveness guarantee).
pub fn handle_public_refund_expired(ctx: Context<PublicRefundExpired>) -> Result<()> {
    let clock = Clock::get()?;
    require!(clock.slot > ctx.accounts.request.expires_slot, ZkInferError::RequestNotExpired);

    let amount = ctx.accounts.request.amount_lamports;
    transfer_from_program_account(
        &ctx.accounts.request.to_account_info(),
        &ctx.accounts.user.to_account_info(),
        amount,
    )?;

    let request = &mut ctx.accounts.request;
    request.status = RequestStatus::Expired;
    request.resolved_slot = clock.slot;

    emit!(RequestExpired { request: request.key(), refunded_lamports: amount });
    msg!("zkInfer: request expired, {} lamports refunded", amount);
    Ok(())
}
