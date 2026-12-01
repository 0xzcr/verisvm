use anchor_lang::prelude::*;

use crate::{
    error::ZkInferError,
    state::{InferenceRequest, RequestStatus},
};

#[derive(Accounts)]
pub struct UserCloseRequest<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(
        mut,
        close = user,
        has_one = user,
        constraint = request.status != RequestStatus::Pending @ ZkInferError::RequestStillPending
    )]
    pub request: Account<'info, InferenceRequest>,
}

/// Reclaim the rent of a settled request. Keeps on-chain state bounded at scale:
/// the transaction history (and events) remain the permanent audit trail.
pub fn handle_user_close_request(_ctx: Context<UserCloseRequest>) -> Result<()> {
    Ok(())
}
