use anchor_lang::prelude::*;

use crate::{events::ModelStatusChanged, state::Model};

#[derive(Accounts)]
pub struct ModelSetActive<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub model: Account<'info, Model>,
}

/// Pause or resume new requests for a model. Pending requests are unaffected.
pub fn handle_model_set_active(ctx: Context<ModelSetActive>, active: bool) -> Result<()> {
    let model = &mut ctx.accounts.model;
    model.active = active;
    emit!(ModelStatusChanged { model: model.key(), active });
    Ok(())
}
